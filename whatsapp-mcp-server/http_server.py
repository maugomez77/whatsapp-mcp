"""Public MCP server for the Grok connector.

This is deliberately a separate entry point from main.py (the local stdio
server used by OpenCode):

  * Streamable HTTP on 127.0.0.1, never exposed directly; the OAuth proxy is
    the only public entry point.
  * messages.db is opened read-only (WHATSAPP_DB_READONLY is set by launchd).
  * Reads are clamped to HISTORY_DAYS (default 90).
  * send_message is registered but fails closed unless a local flag file
    exists and the recipient is on a local allowlist. There is no way to
    enable it remotely.
  * send_file / send_audio_message / download_media are intentionally absent:
    they take an absolute path, so a remote caller could exfiltrate any file
    the user can read.
"""

import hashlib
import json
import os
import time
from collections import deque
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

import whatsapp as wa
from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError

STATE_DIR = Path(os.environ.get("WHATSAPP_CONNECTOR_STATE", Path.home() / ".whatsapp-mcp"))
SEND_ENABLE_FILE = Path(os.environ.get("SEND_ENABLE_FILE", STATE_DIR / "send-enabled"))
SEND_ALLOWLIST_FILE = Path(os.environ.get("SEND_ALLOWLIST_FILE", STATE_DIR / "send-allowlist.txt"))
AUDIT_LOG = Path(os.environ.get("AUDIT_LOG", Path.home() / "Library/Logs/whatsapp-mcp-connector.log"))

HISTORY_DAYS = int(os.environ.get("HISTORY_DAYS", "90"))
MAX_SENDS_PER_HOUR = int(os.environ.get("MAX_SENDS_PER_HOUR", "10"))
MAX_SENDS_PER_DAY = int(os.environ.get("MAX_SENDS_PER_DAY", "50"))


def _plain(value: Any) -> Any:
    """JSON-safe conversion; mirrors main._plain for the local server."""
    import dataclasses
    from datetime import date

    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return _plain(dataclasses.asdict(value))
    if isinstance(value, dict):
        return {key: _plain(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(item) for item in value]
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return value


def _cutoff() -> Optional[datetime]:
    if HISTORY_DAYS <= 0:
        return None
    return datetime.now().astimezone() - timedelta(days=HISTORY_DAYS)


def _in_window(timestamp: Optional[datetime]) -> bool:
    cutoff = _cutoff()
    if cutoff is None or timestamp is None:
        return True
    return timestamp >= cutoff


def _clamp_after(after: Optional[str]) -> Optional[str]:
    """Never let a caller read further back than HISTORY_DAYS.

    One extra day of slack avoids timezone/DST edge cases in the SQL string
    comparison; the window is a privacy boundary, not an audit control.
    """
    cutoff = _cutoff()
    if cutoff is None:
        return after
    floor = cutoff - timedelta(days=1)
    if after:
        try:
            requested = datetime.fromisoformat(after)
        except ValueError:
            return after  # whatsapp.list_messages raises a clean error
        if requested.tzinfo is None:
            requested = requested.astimezone()
        if requested >= floor:
            return after
    return floor.isoformat(sep=" ")


def _audit(event: Dict[str, Any]) -> None:
    AUDIT_LOG.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps({"ts": datetime.now().astimezone().isoformat(), **event}) + "\n"
    fd = os.open(AUDIT_LOG, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
    try:
        os.write(fd, line.encode())
    finally:
        os.close(fd)


mcp = MCPServer("whatsapp")


@mcp.tool()
def search_contacts(query: str) -> List[Dict[str, Any]]:
    """Search WhatsApp contacts by name or phone number.

    Args:
        query: Search term to match against contact names or phone numbers
    """
    _audit({"tool": "search_contacts"})
    return _plain(wa.search_contacts(query))


@mcp.tool()
def list_messages(
    after: Optional[str] = None,
    before: Optional[str] = None,
    sender_phone_number: Optional[str] = None,
    chat_jid: Optional[str] = None,
    query: Optional[str] = None,
    limit: int = 20,
    page: int = 0,
    include_context: bool = True,
    context_before: int = 1,
    context_after: int = 1,
) -> str:
    """Get WhatsApp messages matching specified criteria with optional context.

    Only messages from the last 90 days are available.

    Args:
        after: Optional ISO-8601 string; earlier values are clamped to the window
        before: Optional ISO-8601 formatted string to only return messages before this date
        sender_phone_number: Optional phone number to filter messages by sender
        chat_jid: Optional chat JID to filter messages by chat
        query: Optional search term to filter messages by content
        limit: Maximum number of messages to return (default 20)
        page: Page number for pagination (default 0)
        include_context: Whether to include messages before and after matches (default True)
        context_before: Number of messages to include before each match (default 1)
        context_after: Number of messages to include after each match (default 1)
    """
    _audit({"tool": "list_messages", "chat_jid": chat_jid, "query": bool(query)})
    try:
        messages = wa.list_messages(
            after=_clamp_after(after),
            before=before,
            sender_phone_number=sender_phone_number,
            chat_jid=chat_jid,
            query=query,
            limit=limit,
            page=page,
            include_context=include_context,
            context_before=context_before,
            context_after=context_after,
        )
    except ValueError as exc:
        raise ToolError(str(exc)) from exc
    return messages


@mcp.tool()
def list_chats(
    query: Optional[str] = None,
    limit: int = 20,
    page: int = 0,
    include_last_message: bool = True,
    sort_by: str = "last_active",
) -> List[Dict[str, Any]]:
    """Get WhatsApp chats matching specified criteria.

    Chats last active more than 90 days ago are omitted.

    Args:
        query: Optional search term to filter chats by name or JID
        limit: Maximum number of chats to return (default 20)
        page: Page number for pagination (default 0)
        include_last_message: Whether to include the last message in each chat (default True)
        sort_by: Field to sort results by, either "last_active" or "name" (default "last_active")
    """
    _audit({"tool": "list_chats", "query": bool(query)})
    chats = wa.list_chats(
        query=query,
        limit=limit,
        page=page,
        include_last_message=include_last_message,
        sort_by=sort_by,
    )
    return _plain([chat for chat in chats if _in_window(chat.last_message_time)])


@mcp.tool()
def get_chat(chat_jid: str, include_last_message: bool = True) -> Optional[Dict[str, Any]]:
    """Get WhatsApp chat metadata by JID.

    Args:
        chat_jid: The JID of the chat to retrieve
        include_last_message: Whether to include the last message (default True)
    """
    _audit({"tool": "get_chat", "chat_jid": chat_jid})
    chat = wa.get_chat(chat_jid, include_last_message)
    if chat is not None and not _in_window(chat.last_message_time):
        chat.last_message = ""
        chat.last_sender = ""
        chat.last_is_from_me = 0
    return _plain(chat)


@mcp.tool()
def get_direct_chat_by_contact(sender_phone_number: str) -> Optional[Dict[str, Any]]:
    """Get WhatsApp chat metadata by sender phone number.

    Args:
        sender_phone_number: The phone number to search for
    """
    _audit({"tool": "get_direct_chat_by_contact"})
    chat = wa.get_direct_chat_by_contact(sender_phone_number)
    if chat is not None and not _in_window(chat.last_message_time):
        chat.last_message = ""
        chat.last_sender = ""
        chat.last_is_from_me = 0
    return _plain(chat)


@mcp.tool()
def get_contact_chats(jid: str, limit: int = 20, page: int = 0) -> List[Dict[str, Any]]:
    """Get all WhatsApp chats involving the contact.

    Chats last active more than 90 days ago are omitted.

    Args:
        jid: The contact's JID to search for
        limit: Maximum number of chats to return (default 20)
        page: Page number for pagination (default 0)
    """
    _audit({"tool": "get_contact_chats", "jid": jid})
    chats = wa.get_contact_chats(jid, limit, page)
    return _plain([chat for chat in chats if _in_window(chat.last_message_time)])


@mcp.tool()
def get_last_interaction(jid: str) -> Optional[str]:
    """Get most recent WhatsApp message involving the contact.

    Args:
        jid: The JID of the contact to search for
    """
    _audit({"tool": "get_last_interaction", "jid": jid})
    conn = wa._connect()
    try:
        row = conn.execute(
            "SELECT timestamp FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT 1",
            (jid,),
        ).fetchone()
    except Exception:
        row = None
    finally:
        conn.close()
    if row is None:
        return None
    try:
        last = datetime.fromisoformat(row[0])
    except ValueError:
        return None
    if not _in_window(last):
        return None
    return wa.get_last_interaction(jid)


@mcp.tool()
def get_message_context(
    message_id: str, before: int = 5, after: int = 5
) -> Optional[Dict[str, Any]]:
    """Get context around a specific WhatsApp message.

    Args:
        message_id: The ID of the message to get context for
        before: Number of messages to include before the target message (default 5)
        after: Number of messages to include after the target message (default 5)
    """
    _audit({"tool": "get_message_context"})
    try:
        context = wa.get_message_context(message_id, before, after)
    except ValueError as exc:
        raise ToolError(str(exc)) from exc
    if context is not None and not _in_window(context.message.timestamp):
        raise ToolError("message is older than the 90-day window")
    return _plain(context)


_sends: "deque[float]" = deque()
_last_send: Dict[str, tuple] = {}


def _require_send_enabled() -> None:
    if not SEND_ENABLE_FILE.exists():
        raise ToolError(
            "sending is disabled on this server; the owner must create "
            f"{SEND_ENABLE_FILE} locally to enable it"
        )


def _digits(value: str) -> str:
    return "".join(ch for ch in value.split("@")[0] if ch.isdigit())


def _recipient_allowed(recipient: str) -> bool:
    if not SEND_ALLOWLIST_FILE.exists():
        return False
    entries = [
        line.strip()
        for line in SEND_ALLOWLIST_FILE.read_text().splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    if not entries:
        return False
    target = recipient.strip().lower()
    target_digits = _digits(target)
    for entry in entries:
        entry_l = entry.strip().lower()
        if "@" in entry_l:
            if entry_l == target:
                return True
            if target_digits and _digits(entry_l) == target_digits:
                return True
        elif target_digits and _digits(entry_l) == target_digits:
            return True
    return False


def _check_rate_limit() -> None:
    now = time.time()
    while _sends and now - _sends[0] > 86400:
        _sends.popleft()
    hour_ago = sum(1 for ts in _sends if now - ts <= 3600)
    if hour_ago >= MAX_SENDS_PER_HOUR:
        raise ToolError(f"send rate limit reached ({MAX_SENDS_PER_HOUR}/hour)")
    if len(_sends) >= MAX_SENDS_PER_DAY:
        raise ToolError(f"send rate limit reached ({MAX_SENDS_PER_DAY}/day)")


@mcp.tool()
def send_message(recipient: str, message: str) -> Dict[str, Any]:
    """Send a WhatsApp message to a person or group.

    Only recipients on the owner's local allowlist are accepted, and sending
    must be enabled locally. For group chats use the JID.

    Args:
        recipient: The recipient - either a phone number with country code but no + or other symbols,
                 or a JID (e.g., "123456789@s.whatsapp.net" or a group JID like "123456789@g.us")
        message: The message text to send
    """
    _require_send_enabled()
    if not _recipient_allowed(recipient):
        _audit({"tool": "send_message", "denied": "recipient", "recipient": recipient})
        raise ToolError("recipient is not on the local send allowlist")
    digest = hashlib.sha256(message.encode()).hexdigest()
    key = f"{recipient.lower()}:{digest}"
    if key in _last_send and time.time() - _last_send[key] < 60:
        raise ToolError("identical message already sent to this recipient in the last minute")
    _check_rate_limit()

    success, status = wa.send_message(recipient, message)
    if success:
        _sends.append(time.time())
        _last_send[key] = time.time()
    _audit(
        {
            "tool": "send_message",
            "recipient": recipient,
            "chars": len(message),
            "sha256": digest,
            "success": success,
        }
    )
    return {"success": success, "message": status}


if __name__ == "__main__":
    port = int(os.environ.get("WHATSAPP_HTTP_PORT", "8776"))
    mcp.run(
        transport="streamable-http",
        host="127.0.0.1",
        port=port,
        streamable_http_path="/mcp",
        max_request_body_size=1_048_576,
        max_sessions=20,
        session_idle_timeout=600,
    )
