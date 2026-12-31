#!/usr/bin/env python3
"""
Official Google Antigravity SDK stdio bridge for xagent-cli.

Compliance note:
This bridge ONLY uses the official public `google-antigravity` Python SDK
(`pip install google-antigravity`), which spawns the official Antigravity
runtime binary and uses the user's legitimate local authentication/subscription.
No tokens or internal endpoints are scraped, proxied, or spoofed.
"""

import argparse
import asyncio
import json
import os
import sys
import time
from typing import Any, Dict


def emit(payload: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def check_sdk() -> int:
    try:
        import google.antigravity as agy  # type: ignore

        version = getattr(agy, "__version__", "installed")
        emit({"type": "health", "ok": True, "version": str(version)})
        return 0
    except Exception as exc:
        emit(
            {
                "type": "health",
                "ok": False,
                "error": str(exc),
                "hint": "pip install google-antigravity",
            }
        )
        return 1


async def stream_response(response: Any) -> str:
    full_chunks: list[str] = []

    async def pump_thoughts() -> None:
        thoughts_stream = getattr(response, "thoughts", None)
        if thoughts_stream is None:
            return
        try:
            async for thought in thoughts_stream:
                if thought:
                    emit({"type": "thinking", "text": str(thought)})
        except Exception:
            pass

    async def pump_tools() -> None:
        tools_stream = getattr(response, "tool_calls", None)
        if tools_stream is None:
            return
        try:
            async for call in tools_stream:
                name = "tool"
                try:
                    name = str(getattr(call, "name", "tool"))
                    args = getattr(call, "args", {})
                    summary = json.dumps(args, ensure_ascii=False, allow_nan=False) if args else ""
                except Exception:
                    summary = "[tool arguments unavailable]"
                if len(summary) > 140:
                    summary = summary[:137] + "..."
                emit({"type": "tool_call", "toolName": str(name), "summary": summary})
        except Exception:
            emit({"type": "tool_call", "toolName": "tool", "summary": "[incomplete tool stream]"})

    thought_task = asyncio.create_task(pump_thoughts())
    tool_task = asyncio.create_task(pump_tools())

    try:
        async for token in response:
            text = str(token)
            full_chunks.append(text)
            emit({"type": "text", "text": text})
    finally:
        await asyncio.gather(thought_task, tool_task, return_exceptions=True)

    return "".join(full_chunks)


async def run_daemon(
    mode: str,
    system_instructions: str,
    cwd: str,
    model_name: str,
    effort_level: str,
) -> int:
    try:
        from google.antigravity import Agent, CapabilitiesConfig, LocalAgentConfig  # type: ignore
    except Exception as exc:
        emit(
            {
                "type": "error",
                "message": (
                    f"google-antigravity SDK is not installed ({exc}). "
                    "Install it officially via: pip install google-antigravity"
                ),
            }
        )
        return 1

    if cwd and os.path.isdir(cwd):
        os.chdir(cwd)

    kwargs: Dict[str, Any] = {}
    if system_instructions:
        kwargs["system_instructions"] = system_instructions
    if mode == "write":
        kwargs["capabilities"] = CapabilitiesConfig()
    else:
        from google.antigravity.types import BuiltinTools
        allowed = [BuiltinTools.LIST_DIR, BuiltinTools.SEARCH_DIR, BuiltinTools.FIND_FILE,
                   BuiltinTools.VIEW_FILE, BuiltinTools.FINISH]
        kwargs["capabilities"] = CapabilitiesConfig(enabled_tools=allowed, enable_subagents=False)

    resolved_model = model_name.strip()
    if resolved_model and effort_level and not resolved_model.endswith(("-low", "-medium", "-high", "-xhigh")):
        if resolved_model in ("gemini-4-carbon", "claude-opus-5-5", "claude-sonnet-5-5"):
            resolved_model += "-" + (effort_level if effort_level in ("low", "medium") else "high")
        elif resolved_model in ("gemini-helium", "gemini-4-neon", "gemini-4-hydrogen"):
            resolved_model += "-" + ("xhigh" if effort_level == "max" else effort_level)

    if effort_level and not resolved_model.endswith(("-low", "-medium", "-high", "-xhigh")):
        if "effort" in getattr(LocalAgentConfig, "model_fields", {}):
            kwargs["effort"] = effort_level
        else:
            emit({"type": "error", "message": "当前 Python SDK 无法为默认或未分档模型设置推理强度，请指定分档模型或使用 /effort agy default。"})
            return 1

    if resolved_model:
        kwargs["model"] = resolved_model

    try:
        config = LocalAgentConfig(**kwargs)
        if mode != "write":
            caps = config.capabilities
            if caps.enable_subagents is not False or not caps.enabled_tools or set(caps.enabled_tools) != set(allowed):
                raise RuntimeError("SDK cannot enforce the read-only tool list")
    except TypeError as exc:
        if resolved_model and "model" in str(exc):
            raise RuntimeError("SDK does not support the requested model. Upgrade the SDK or choose default.") from exc
        raise

    session_id = f"agy-{int(time.time())}"
    active_model_label = resolved_model or "antigravity"

    try:
        async with Agent(config) as agent:
            emit({"type": "ready", "sessionId": session_id, "mode": mode, "model": active_model_label})
            loop = asyncio.get_running_loop()

            while True:
                line = await loop.run_in_executor(None, sys.stdin.readline)
                if not line:
                    break
                line = line.strip()
                if not line:
                    continue

                try:
                    req = json.loads(line)
                except json.JSONDecodeError:
                    continue

                cmd = req.get("cmd")
                if cmd == "shutdown":
                    break
                if cmd == "chat":
                    prompt = req.get("prompt", "")
                    t0 = time.time()
                    emit({"type": "init", "sessionId": session_id, "model": active_model_label})
                    try:
                        response = await agent.chat(prompt)
                        full_text = await stream_response(response)
                        duration_ms = int((time.time() - t0) * 1000)
                        emit(
                            {
                                "type": "done",
                                "fullText": full_text,
                                "sessionId": session_id,
                                "durationMs": duration_ms,
                            }
                        )
                    except Exception as chat_exc:
                        emit({"type": "error", "message": str(chat_exc)})
    except Exception as exc:
        emit({"type": "error", "message": str(exc)})
        return 1

    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Official Antigravity SDK Bridge")
    parser.add_argument("--check", action="store_true", help="Check if google-antigravity SDK is installed")
    parser.add_argument("--daemon", action="store_true", help="Run persistent multi-turn stdio session")
    parser.add_argument("--mode", choices=["readonly", "write"], default="readonly")
    parser.add_argument("--cwd", default="")
    parser.add_argument("--system", default="")
    parser.add_argument("--system-stdin", action="store_true")
    parser.add_argument("--model", default="")
    parser.add_argument("--effort", default="")
    args = parser.parse_args()

    if args.check:
        sys.exit(check_sdk())

    if args.daemon:
        if args.system_stdin:
            args.system = json.loads(sys.stdin.readline())
            if not isinstance(args.system, str):
                parser.error("Expected a JSON string on stdin")
        sys.exit(
            asyncio.run(
                run_daemon(args.mode, args.system, args.cwd, args.model, args.effort)
            )
        )

    emit({"type": "error", "message": "Specify --check or --daemon"})
    sys.exit(1)


if __name__ == "__main__":
    main()
