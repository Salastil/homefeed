#!/usr/bin/env python3
"""
Homefeed <-> twscrape bridge.

Reads a single JSON request from stdin (so auth_token/ct0 never appear in argv/ps),
executes one GraphQL operation using twscrape's own Account/HttpClient/XClIdGen/
GQL_OPS/GQL_FEATURES/models, and writes a single JSON response to stdout containing:
  - ok: bool
  - operation: str
  - rateLimit: { limit, remaining, reset } (exact X x-rate-limit-* headers)
  - tweets: [...] (for timeline/search ops)
  - user: {...} (for UserByScreenName)
  - tweet: {...} (for TweetDetail)
  - failureKind: 'rate_limit' | 'bare_429' | 'auth_rejected' | 'suspended' | 'search_error' | 'transport' | 'unknown'
  - error: str | None
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from typing import Any
from urllib.parse import urlparse

from twscrape.account import Account
from twscrape.api import (
    ARTICLE_FIELD_TOGGLES,
    GQL_FEATURES,
    GQL_URL,
    OP_ListLatestTweetsTimeline,
    OP_SearchTimeline,
    OP_TweetDetail,
    OP_UserByScreenName,
    OP_UserTweets,
    OP_UserTweetsAndReplies,
)
from twscrape.models import Tweet, parse_tweet, parse_tweets, parse_user
from twscrape.queue_client import (
    SUSPENDED_SEARCH_GATE,
    add_missing_features,
    has_data,
    has_error,
    parse_missing_features,
)
from twscrape.utils import encode_params
from twscrape.xclid import XClIdAccountError, XClIdGen, XClIdParseError


def _extract_rate_limit(headers: Any) -> dict[str, int | None]:
    def _int(name: str) -> int | None:
        val = headers.get(name)
        if val is None:
            return None
        try:
            return int(val)
        except (TypeError, ValueError):
            return None

    return {
        "limit": _int("x-rate-limit-limit"),
        "remaining": _int("x-rate-limit-remaining"),
        "reset": _int("x-rate-limit-reset"),
    }


def _best_video_url(video: Any) -> str | None:
    variants = getattr(video, "variants", None) or []
    mp4s = [v for v in variants if getattr(v, "contentType", "") == "video/mp4" and getattr(v, "url", None)]
    pool = mp4s or [v for v in variants if getattr(v, "url", None)]
    if not pool:
        return None
    pool.sort(key=lambda v: getattr(v, "bitrate", 0) or 0, reverse=True)
    return pool[0].url


def _serialize_media(tweet: Tweet) -> list[dict[str, Any]]:
    media = getattr(tweet, "media", None)
    if not media:
        return []
    out: list[dict[str, Any]] = []
    for p in getattr(media, "photos", None) or []:
        if getattr(p, "url", None):
            out.append({
                "type": "photo",
                "url": p.url,
                "thumbnailUrl": None,
                "width": getattr(p, "width", None),
                "height": getattr(p, "height", None),
            })
    for v in getattr(media, "videos", None) or []:
        url = _best_video_url(v)
        if url:
            out.append({
                "type": "video",
                "url": url,
                "thumbnailUrl": getattr(v, "thumbnailUrl", None),
                "width": getattr(v, "width", None),
                "height": getattr(v, "height", None),
            })
    for a in getattr(media, "animated", None) or []:
        if getattr(a, "videoUrl", None):
            out.append({
                "type": "gif",
                "url": a.videoUrl,
                "thumbnailUrl": getattr(a, "thumbnailUrl", None),
                "width": getattr(a, "width", None),
                "height": getattr(a, "height", None),
            })
    return out[:4]


def _serialize_quoted(t: Tweet | None) -> dict[str, Any] | None:
    if not t:
        return None
    media = _serialize_media(t)
    first_img = None
    for m in media:
        if m["type"] == "photo":
            first_img = m["url"]
            break
        if m["thumbnailUrl"]:
            first_img = m["thumbnailUrl"]
            break
    user = getattr(t, "user", None)
    handle = getattr(user, "username", None) or "unknown"
    name = getattr(user, "displayname", None) or handle
    return {
        "id": str(t.id_str or t.id),
        "authorName": name,
        "authorHandle": handle,
        "text": t.rawContent or "",
        "imageUrl": first_img,
        "link": t.url or f"https://x.com/{handle}/status/{t.id_str or t.id}",
    }


def _serialize_tweet(t: Tweet) -> dict[str, Any]:
    reposted_by: str | None = None
    actual = t
    if getattr(t, "retweetedTweet", None) is not None:
        reposted_by = getattr(getattr(t, "user", None), "username", None)
        actual = t.retweetedTweet  # type: ignore[assignment]

    user = getattr(actual, "user", None)
    handle = getattr(user, "username", None) or "unknown"
    name = getattr(user, "displayname", None) or handle
    avatar = getattr(user, "profileImageUrl", None) or None
    if avatar:
        avatar = avatar.replace("_normal.", "_400x400.")

    in_reply_to_id = getattr(actual, "inReplyToTweetIdStr", None) or (
        str(actual.inReplyToTweetId) if getattr(actual, "inReplyToTweetId", None) else None
    )
    in_reply_user = getattr(actual, "inReplyToUser", None)
    in_reply_handle = (
        getattr(actual, "inReplyToScreenName", None)
        or getattr(in_reply_user, "username", None)
        or None
    )

    return {
        "id": str(actual.id_str or actual.id),
        "url": actual.url or f"https://x.com/{handle}/status/{actual.id_str or actual.id}",
        "publishedAt": actual.date.isoformat() if getattr(actual, "date", None) else None,
        "text": actual.rawContent or "",
        "authorName": name,
        "authorHandle": handle,
        "avatarUrl": avatar,
        "media": _serialize_media(actual),
        "repostedByHandle": reposted_by,
        "quotedTweet": _serialize_quoted(getattr(actual, "quotedTweet", None)),
        "inReplyToTweetId": in_reply_to_id,
        "inReplyToHandle": in_reply_handle,
    }


XCLID_CACHE_PATH = os.environ.get("TWSCRAPE_XCLID_CACHE", "/tmp/homefeed-xclid-cache.json")
XCLID_TTL_SECS = 30 * 60


def _load_cached_xclid() -> XClIdGen | None:
    try:
        with open(XCLID_CACHE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        if time.time() - float(data.get("ts", 0)) > XCLID_TTL_SECS:
            return None
        vk_bytes = data.get("vk_bytes")
        anim_key = data.get("anim_key")
        if isinstance(vk_bytes, list) and isinstance(anim_key, str) and vk_bytes and anim_key:
            return XClIdGen(vk_bytes, anim_key)
    except Exception:
        pass
    return None


def _save_cached_xclid(gen: XClIdGen) -> None:
    try:
        with open(XCLID_CACHE_PATH, "w", encoding="utf-8") as f:
            json.dump({"ts": time.time(), "vk_bytes": gen.vk_bytes, "anim_key": gen.anim_key}, f)
    except Exception:
        pass


async def _get_xclid(
    primary_cookies: dict[str, str],
    fallback_cookies: list[dict[str, str]],
    proxy: str | None = None,
    fresh: bool = False,
) -> XClIdGen:
    if not fresh:
        cached = _load_cached_xclid()
        if cached is not None:
            return cached

    last_err: Exception | None = None
    for cookies in [primary_cookies, *fallback_cookies]:
        try:
            gen = await XClIdGen.create(proxy=proxy, cookies=cookies)
            _save_cached_xclid(gen)
            return gen
        except Exception as e:
            last_err = e
            continue

    assert last_err is not None
    raise last_err


async def _gql_request(
    account: Account,
    op: str,
    kv: dict[str, Any],
    ft_extra: dict[str, Any] | None = None,
    toggles: dict[str, Any] | None = None,
    proxy: str | None = None,
    fallback_cookies: list[dict[str, str]] | None = None,
) -> tuple[Any, dict[str, int | None], str | None, str | None]:
    """
    Executes one GQL GET call with x-client-transaction-id signing and self-healing
    for missing GQL_FEATURES (code 336). Returns (response, rate_limit, failure_kind, error_msg).
    """
    url = f"{GQL_URL}/{op}"
    path = urlparse(url).path or "/"
    features = {**GQL_FEATURES, **(ft_extra or {})}
    params: dict[str, Any] = {"variables": kv, "features": features}
    if toggles:
        params["fieldToggles"] = toggles
    encoded = encode_params(params)

    client = account.make_client(proxy=proxy)
    try:
        try:
            gen = await _get_xclid(account.cookies, fallback_cookies or [], proxy=proxy, fresh=False)
        except XClIdAccountError as e:
            return None, {"limit": None, "remaining": None, "reset": None}, "auth_rejected", str(e)
        except XClIdParseError as e:
            return None, {"limit": None, "remaining": None, "reset": None}, "transport", str(e)

        rep = None
        for attempt in range(3):
            hdr = {"x-client-transaction-id": gen.calc("GET", path)}
            rep = await client.request("GET", url, params=encoded, headers=hdr)
            if rep.status_code == 404 and attempt < 2:
                gen = await _get_xclid(account.cookies, fallback_cookies or [], proxy=proxy, fresh=True)
                await asyncio.sleep(1)
                continue
            break

        assert rep is not None
        rl = _extract_rate_limit(rep.headers)

        # HTML error (Cloudflare / WAF)
        ctype = rep.headers.get("content-type", "")
        if "text/html" in ctype and rep.status_code >= 400 and rep.status_code != 429:
            return rep, rl, "transport", f"Blocked by HTML/WAF ({rep.status_code})"

        try:
            res = rep.json()
        except Exception:
            res = {}

        errors: list[str] = []
        if isinstance(res, dict) and isinstance(res.get("errors"), list):
            errors = [f"({x.get('code', -1)}) {x.get('message', '')}" for x in res["errors"] if isinstance(x, dict)]
        err_msg = "; ".join(dict.fromkeys(errors))

        # Self-heal missing feature flags (336) once
        if has_error(errors, "(336) The following features cannot be null"):
            missing = parse_missing_features(err_msg)
            if missing and add_missing_features(encoded, missing):
                hdr = {"x-client-transaction-id": gen.calc("GET", path)}
                rep = await client.request("GET", url, params=encoded, headers=hdr)
                rl = _extract_rate_limit(rep.headers)
                try:
                    res = rep.json()
                except Exception:
                    res = {}
                errors = []
                if isinstance(res, dict) and isinstance(res.get("errors"), list):
                    errors = [f"({x.get('code', -1)}) {x.get('message', '')}" for x in res["errors"] if isinstance(x, dict)]
                err_msg = "; ".join(dict.fromkeys(errors))

        # Classify errors (matching twscrape + teapawt)
        if rl["remaining"] == 0 and (rl["reset"] or 0) > 0 and not has_data(rep, res):
            return rep, rl, "rate_limit", f"Rate limit exhausted ({rep.status_code})"

        if rep.status_code == 429 or (has_error(errors, "(88) Rate limit exceeded") and not has_data(rep, res)):
            if rl["reset"] and rl["reset"] > 0:
                return rep, rl, "rate_limit", err_msg or "HTTP 429 rate limited"
            return rep, rl, "bare_429", err_msg or "HTTP 429 without rate-limit headers"

        if has_error(errors, "(32) Could not authenticate you") or has_error(errors, "(326) Authorization: Denied by access control"):
            return rep, rl, "auth_rejected", err_msg

        if rep.status_code in (401, 403) and not has_data(rep, res):
            if has_error(errors, "(64) Your account is suspended") or SUSPENDED_SEARCH_GATE in err_msg:
                return rep, rl, "suspended", err_msg or "Account suspended"
            return rep, rl, "auth_rejected", err_msg or f"HTTP {rep.status_code} authentication rejected"

        if has_error(errors, "(64) Your account is suspended") or SUSPENDED_SEARCH_GATE in err_msg:
            return rep, rl, "suspended", err_msg or "Account suspended"

        if rep.status_code == 404:
            return rep, rl, "search_error", "HTTP 404 from X GraphQL endpoint"

        if err_msg and not has_data(rep, res):
            if "_Missing: No status found with that ID" in err_msg:
                return rep, rl, None, None
            kind = "search_error" if "SearchTimeline" in op else "transport"
            return rep, rl, kind, err_msg

        if rep.status_code >= 400:
            return rep, rl, "transport", f"HTTP {rep.status_code}"

        return rep, rl, None, None
    except Exception as e:
        return None, {"limit": None, "remaining": None, "reset": None}, "transport", str(e)
    finally:
        await client.aclose()


async def _run(req: dict[str, Any]) -> dict[str, Any]:
    operation = str(req.get("operation") or "")
    acc_data = req.get("account") or {}
    username = str(acc_data.get("username") or "account")
    cookies = dict(acc_data.get("cookies") or {})
    if acc_data.get("authToken"):
        cookies["auth_token"] = str(acc_data["authToken"])
    if acc_data.get("ct0"):
        cookies["ct0"] = str(acc_data["ct0"])
    proxy = acc_data.get("proxy") or None
    fallback_cookies: list[dict[str, str]] = [
        dict(c) for c in (req.get("xclidFallbackCookies") or []) if isinstance(c, dict)
    ]
    limit = int(req.get("limit") or 20)

    account = Account(
        username=username,
        password="_",
        email="_",
        email_password="_",
        user_agent="@chrome",
        active=True,
        locks={},
        stats={},
        headers={},
        cookies=cookies,
        proxy=proxy,
    )

    if operation == "UserByScreenName":
        screen_name = str(req.get("screenName") or "").lstrip("@")
        ft_extra = {
            "highlights_tweets_tab_ui_enabled": True,
            "hidden_profile_likes_enabled": True,
            "creator_subscriptions_tweet_preview_api_enabled": True,
            "hidden_profile_subscriptions_enabled": True,
            "subscriptions_verification_info_verified_since_enabled": True,
            "subscriptions_verification_info_is_identity_verified_enabled": False,
            "responsive_web_twitter_article_notes_tab_enabled": False,
            "subscriptions_feature_can_gift_premium": False,
            "profile_label_improvements_pcf_label_in_post_enabled": False,
        }
        rep, rl, fail_kind, err = await _gql_request(
            account,
            OP_UserByScreenName,
            {"screen_name": screen_name, "withSafetyModeUserFields": True},
            ft_extra=ft_extra,
            proxy=proxy,
            fallback_cookies=fallback_cookies,
        )
        if fail_kind:
            return {"ok": False, "operation": operation, "rateLimit": rl, "failureKind": fail_kind, "error": err}
        user = parse_user(rep) if rep is not None else None
        if not user:
            return {"ok": False, "operation": operation, "rateLimit": rl, "failureKind": "unknown", "error": f"User @{screen_name} not found"}
        return {
            "ok": True,
            "operation": operation,
            "rateLimit": rl,
            "user": {
                "id": str(user.id),
                "username": user.username,
                "displayname": user.displayname,
                "profileImageUrl": user.profileImageUrl,
            },
        }

    if operation == "UserTweets":
        user_id = str(req.get("userId") or "")
        kv = {
            "userId": user_id,
            "count": min(max(limit, 10), 40),
            "includePromotedContent": True,
            "withQuickPromoteEligibilityTweetFields": True,
            "withVoice": True,
            "withV2Timeline": True,
        }
        rep, rl, fail_kind, err = await _gql_request(account, OP_UserTweets, kv, proxy=proxy, fallback_cookies=fallback_cookies)
        if fail_kind:
            return {"ok": False, "operation": operation, "rateLimit": rl, "failureKind": fail_kind, "error": err}
        tweets = list(parse_tweets(rep, limit)) if rep is not None else []
        return {"ok": True, "operation": operation, "rateLimit": rl, "tweets": [_serialize_tweet(t) for t in tweets]}

    if operation == "UserTweetsAndReplies":
        user_id = str(req.get("userId") or "")
        kv = {
            "userId": user_id,
            "count": min(max(limit, 10), 40),
            "includePromotedContent": True,
            "withCommunity": True,
            "withVoice": True,
            "withV2Timeline": True,
        }
        rep, rl, fail_kind, err = await _gql_request(account, OP_UserTweetsAndReplies, kv, proxy=proxy, fallback_cookies=fallback_cookies)
        if fail_kind:
            return {"ok": False, "operation": operation, "rateLimit": rl, "failureKind": fail_kind, "error": err}
        tweets = list(parse_tweets(rep, limit)) if rep is not None else []
        return {"ok": True, "operation": operation, "rateLimit": rl, "tweets": [_serialize_tweet(t) for t in tweets]}

    if operation == "SearchTimeline":
        query = str(req.get("query") or "")
        product = str(req.get("product") or "Latest")
        kv = {
            "rawQuery": query,
            "count": min(max(limit, 10), 40),
            "product": product,
            "querySource": "typed_query",
        }
        toggles = {"withArticleRichContentState": False}
        rep, rl, fail_kind, err = await _gql_request(account, OP_SearchTimeline, kv, toggles=toggles, proxy=proxy, fallback_cookies=fallback_cookies)
        if fail_kind:
            return {"ok": False, "operation": operation, "rateLimit": rl, "failureKind": fail_kind, "error": err}
        tweets = list(parse_tweets(rep, limit)) if rep is not None else []
        return {"ok": True, "operation": operation, "rateLimit": rl, "tweets": [_serialize_tweet(t) for t in tweets]}

    if operation == "ListLatestTweetsTimeline":
        list_id = str(req.get("listId") or "")
        kv = {"listId": list_id, "count": min(max(limit, 10), 40)}
        toggles = {"withArticleRichContentState": False}
        rep, rl, fail_kind, err = await _gql_request(account, OP_ListLatestTweetsTimeline, kv, toggles=toggles, proxy=proxy, fallback_cookies=fallback_cookies)
        if fail_kind:
            return {"ok": False, "operation": operation, "rateLimit": rl, "failureKind": fail_kind, "error": err}
        tweets = list(parse_tweets(rep, limit)) if rep is not None else []
        return {"ok": True, "operation": operation, "rateLimit": rl, "tweets": [_serialize_tweet(t) for t in tweets]}

    if operation == "TweetDetail":
        tweet_id = int(str(req.get("tweetId") or "0"))
        kv = {
            "focalTweetId": str(tweet_id),
            "with_rux_injections": True,
            "includePromotedContent": True,
            "withCommunity": True,
            "withQuickPromoteEligibilityTweetFields": True,
            "withBirdwatchNotes": True,
            "withVoice": True,
            "withV2Timeline": True,
        }
        rep, rl, fail_kind, err = await _gql_request(account, OP_TweetDetail, kv, toggles=ARTICLE_FIELD_TOGGLES, proxy=proxy, fallback_cookies=fallback_cookies)
        if fail_kind:
            return {"ok": False, "operation": operation, "rateLimit": rl, "failureKind": fail_kind, "error": err}
        tw = parse_tweet(rep, tweet_id) if rep is not None else None
        return {"ok": True, "operation": operation, "rateLimit": rl, "tweet": _serialize_tweet(tw) if tw else None}

    return {
        "ok": False,
        "operation": operation,
        "rateLimit": {"limit": None, "remaining": None, "reset": None},
        "failureKind": "unknown",
        "error": f"Unsupported operation: {operation}",
    }


def main() -> None:
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except Exception as e:
        print(json.dumps({"ok": False, "failureKind": "unknown", "error": f"Invalid stdin JSON: {e}"}))
        sys.exit(1)

    res = asyncio.run(_run(req))
    print(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()
