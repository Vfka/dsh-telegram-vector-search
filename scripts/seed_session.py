#!/usr/bin/env python3
"""Посев первой сессии в воркспейс «Telegram Vector Search» + уборка ошибочных сессий в Daily.

Owner-RPC через локальный /api (та же механика, что в скилле workspace-create):
  1. launch-token из /tmp/dsh.log -> owner-cookie;
  2. session/create с workspaceId нового воркспейса;
  3. session/prompt со стартовым сообщением;
  4. session/list -> архив сессий с ошибочными заголовками из Daily (stopActivity).

Зависимости: только Python 3 stdlib.
"""
from __future__ import annotations

import argparse
import http.cookiejar
import json
import re
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

DEFAULT_PORT = 3079
DEFAULT_LOG = "/tmp/dsh.log"
TOKEN_RE = re.compile(r"token=([A-Za-z0-9._-]+)")

TG_WS_ID = "5da919a8-762d-4376-864b-59027b8cfe20"   # Telegram Vector Search
DAILY_WS_ID = "225ebf03-98a1-432a-83c6-996b663a6f9d"  # Daily
STRAY_TITLES = [
    "Продолжение разработки Telegram Vector Search",
    "Проект Telegram Vector Search: сверка планов",
]

STARTER = (
    "Продолжаем проект «Telegram Vector Search» — плагин DSH для импорта Telegram-чатов "
    "и семантического поиска. Прочитай README.md и PLAN.md в этом воркспейсе, сверься "
    "с ними и коротко подтверди готовность. Разработку пока не начинай — жди моей команды."
)


def read_token(log: str) -> str:
    token = None
    with Path(log).open("r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            found = TOKEN_RE.findall(line)
            if found:
                token = found[-1]
    if not token:
        raise RuntimeError(f"в {log} не найден launch-token")
    return token


def make_opener(port: int, token: str) -> urllib.request.OpenerDirector:
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    with opener.open(f"http://127.0.0.1:{port}/?token={token}", timeout=30) as resp:
        resp.read()
    if not any(c.name.startswith("dsh-auth") for c in jar):
        raise RuntimeError("после входа нет dsh-auth cookie")
    return opener


def rpc(opener, port: int, method: str, request: dict) -> dict:
    payload = {
        "type": "client-request",
        "rpcId": str(uuid.uuid4()),
        "method": method,
        "payload": {"args": {"request": request}},
    }
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/{method}",
        data=body, method="POST",
        headers={"Content-Type": "application/json"},
    )
    try:
        with opener.open(req, timeout=120) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"{method}: HTTP {exc.code}: {exc.read().decode('utf-8', 'replace')[:400]}") from exc


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--log", default=DEFAULT_LOG)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    opener = make_opener(args.port, read_token(args.log))

    # 1. Создать сессию в правильном воркспейсе
    session_id = f"session-{uuid.uuid4()}"
    res = rpc(opener, args.port, "session/create", {
        "workspaceId": TG_WS_ID, "sessionId": session_id,
    })
    print("CREATE:", json.dumps(res, ensure_ascii=False)[:300])

    # 2. Стартовое сообщение
    res = rpc(opener, args.port, "session/prompt", {
        "requestId": str(uuid.uuid4()),
        "sessionId": session_id,
        "mode": "queue",
        "content": [{"type": "text", "text": STARTER}],
    })
    print("PROMPT:", json.dumps(res, ensure_ascii=False)[:300])

    # 3. Уборка: сессии с ошибочными заголовками в Daily
    res = rpc(opener, args.port, "session/list", {"_request": {}})
    sessions = []
    if isinstance(res, dict):
        val = res.get("value") or res.get("result") or res
        sessions = val.get("sessions") or val.get("list") or []
    print(f"LIST: найдено сессий {len(sessions)}")
    for s in sessions:
        title = str(s.get("title") or "")
        ws = str(s.get("workspaceId") or "")
        if ws == DAILY_WS_ID and title in STRAY_TITLES:
            sid = s["sessionId"]
            print(f"ARCHIVE stray: {sid} ({title})")
            if not args.dry_run:
                r = rpc(opener, args.port, "workspace/archiveSession", {
                    "sessionId": sid, "stopActivity": True,
                })
                print("  ->", json.dumps(r, ensure_ascii=False)[:200])
    print("NEW_SESSION_ID:", session_id)
    return 0


if __name__ == "__main__":
    sys.exit(main())
