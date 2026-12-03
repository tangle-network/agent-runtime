"""Evaluator-side graph coordination with candidate-UID command execution."""

import asyncio
import base64
import json
import math
import os
import shlex
import time
from pathlib import Path
from typing import Any

from pier.models.agent.context import AgentContext
from pier.environments.base import BaseEnvironment

from .candidate_contract import CandidateContractError, sha256_bytes
from .workspace_boundary import candidate_git_env


async def _run_check(
    agent: Any,
    environment: BaseEnvironment,
    request: dict[str, Any],
    run_dir: Path,
    public_env: dict[str, str],
) -> dict[str, Any]:
    boundary = agent._process_boundary
    contract = agent._contract
    identifier = request["id"]
    command = request["command"]
    arguments = request["args"]
    milliseconds = request["timeoutMs"]
    check_env = dict(request["env"])
    if (
        type(identifier) is not int
        or identifier < 0
        or command != "/bin/sh"
        or not isinstance(arguments, list)
        or len(arguments) != 2
        or arguments[0] != "-c"
        or not isinstance(arguments[1], str)
        or type(milliseconds) is not int
        or milliseconds <= 0
    ):
        raise CandidateContractError("invalid evaluator graph command")
    source = Path(check_env.pop("GRAPH_EVIDENCE"))
    task_file = Path(check_env.pop("GRAPH_INPUT"))
    if (
        source.resolve() != source
        or not source.is_relative_to(run_dir / "graph-evidence")
        or task_file != source / "_input" / "task.json"
        or any(public_env.get(name) != value for name, value in check_env.items())
    ):
        raise CandidateContractError("graph check evidence or public environment changed")
    target = f"{boundary.config.evaluator_root}/graph-evidence/{identifier}"
    for file in source.rglob("*"):
        if file.is_symlink():
            raise CandidateContractError("graph evidence contains a symlink")
        if not file.is_file():
            continue
        content = file.read_bytes()
        await agent._write_verified_file(
            environment,
            file,
            f"{target}/{file.relative_to(source).as_posix()}",
            anchor=boundary.config.evaluator_root,
            mode=0o444,
            digest=sha256_bytes(content),
            byte_length=len(content),
        )
    check_env.update(GRAPH_EVIDENCE=target, GRAPH_INPUT=f"{target}/_input/task.json")
    wrapper, marker = await boundary.stage_wrapper(environment)
    try:
        seconds = min(milliseconds, contract.timeout_ms) / 1000
        call = shlex.join([
            wrapper, marker, str(boundary.config.uid), str(boundary.config.gid),
            f"{seconds:.3f}", "2", "-",
            *(f"{name}={value}" for name, value in check_env.items()),
            command, *arguments,
        ])
        result = await agent._exec(
            environment,
            call,
            cwd=contract.task_root,
            env={
                **candidate_git_env(contract.task_root),
                "HOME": boundary.config.home,
                "TMPDIR": boundary.config.temporary,
                "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            },
            user="root",
            timeout_sec=math.ceil(seconds) + 12,
            check=False,
        )
        timed_out = await boundary.timeout_marker_exists(environment, marker)
        return {
            "id": identifier,
            "exitCode": result.return_code,
            "stdout": (result.stdout or "")[-131072:],
            "stderr": (result.stderr or "")[-131072:],
            "killedBySignal": None,
            "timedOut": timed_out,
        }
    finally:
        await asyncio.shield(boundary.remove_control_files(environment, wrapper, marker))


async def run_graph_in_pier(
    agent: Any,
    environment: BaseEnvironment,
    context: AgentContext,
    *,
    driver: tuple[str, str],
    invocation: bytes,
    trace_run_id: str,
) -> None:
    contract = agent._contract
    root = agent.logs_dir.resolve() / "graph-runtime"
    root.mkdir(mode=0o700)
    workspace = root / "workspace-evidence"
    workspace.mkdir(mode=0o700)
    run_dir = root / "run"
    public_env = dict(contract.env)
    # The zero-model lane has no protected gateway credentials in its host or command environment.
    public_env.pop("PATH", None)
    context.metadata = {**agent._identity_metadata(), "termination": {"kind": "running"}}
    started = time.monotonic()
    async with asyncio.timeout(contract.timeout_ms / 1000):
        with (root / "coordinator.stderr").open("wb") as stderr:
            process = await asyncio.create_subprocess_exec(
                *driver,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=stderr,
                env={"PATH": os.defpath},
                cwd=root,
                limit=4 * 1024 * 1024,
            )
            assert process.stdin is not None and process.stdout is not None

            async def send(value: dict[str, Any]) -> None:
                process.stdin.write((json.dumps(value) + "\n").encode())
                await process.stdin.drain()

            async def execute(request: dict[str, Any]) -> None:
                result = await _run_check(agent, environment, request, run_dir, public_env)
                await send(result)

            try:
                await send({
                    "plan": contract.plan,
                    "taskDigest": contract.receipt["benchmark"]["task"]["digest"],
                    "invocation": base64.b64encode(invocation).decode("ascii"),
                    "traceRunId": trace_run_id,
                    "runDir": str(run_dir),
                    "workspace": str(workspace),
                    "publicEnv": public_env,
                })
                record = None
                async with asyncio.TaskGroup() as actions:
                    while line := await process.stdout.readline():
                        message = json.loads(line)
                        if message.get("kind") == "check":
                            actions.create_task(execute(message))
                        elif message.get("kind") == "complete" and record is None:
                            record = message["graphExecution"]
                            break
                        else:
                            raise CandidateContractError("invalid graph coordinator response")
                process.stdin.close()
                if await process.wait() != 0 or record is None:
                    raise CandidateContractError("graph coordinator produced no terminal record")
            finally:
                if process.returncode is None:
                    process.kill()
                    await asyncio.shield(process.wait())
                await asyncio.shield(agent._process_boundary.kill_and_wait(environment))
                await asyncio.shield(agent._restore_profile_and_capture_solution(environment))
    context.metadata = {
        **agent._identity_metadata(),
        "termination": {"kind": "exit", "exitCode": 0 if record["delivered"] else 1},
        "observedElapsedMs": int((time.monotonic() - started) * 1000),
        "graphExecution": record,
    }
