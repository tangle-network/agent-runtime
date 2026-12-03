"""Evaluator-side graph coordination with candidate-UID command execution."""

import asyncio
import base64
import json
import math
import os
import secrets
import shlex
import tempfile
import time
from pathlib import Path
from typing import Any

from pier.models.agent.context import AgentContext
from pier.environments.base import BaseEnvironment

from .candidate_contract import CandidateContractError, _safe_relative, sha256_bytes
from .workspace_boundary import candidate_git_env


async def _output_file_state(
    agent: Any, environment: BaseEnvironment, path: str
) -> tuple[int, str] | str:
    quoted = shlex.quote(path)
    try:
        result = await agent._exec(
            environment,
            f"""set -eu
file={quoted}
if ! test -e "$file" && ! test -L "$file"; then exit 3; fi
if ! test -f "$file" || test -L "$file" ||
   test "$(realpath -e -- "$file")" != "$file" ||
   test "$(stat -c %h -- "$file")" != 1; then exit 4; fi
stat -c '%s %d:%i %y %z' -- "$file"
""",
            user="root",
            check=False,
            timeout_sec=5,
        )
    except TimeoutError:
        return "timeout"
    except Exception:
        return "capture-failed"
    if result.return_code == 3:
        return "missing"
    if result.return_code == 4:
        return "unsafe-path"
    size, _, identity = (result.stdout or "").strip().partition(" ")
    if result.return_code != 0 or not size.isdigit() or not identity:
        return "capture-failed"
    return int(size), identity


async def _snapshot_outputs(
    agent: Any,
    environment: BaseEnvironment,
    directory: Path,
    prior: dict[str, tuple[int, str] | str],
    max_file_bytes: int,
    max_total_bytes: int,
    timeout_ms: int,
) -> dict[str, Any]:
    directory.mkdir(mode=0o700, parents=True)
    failures: dict[str, str] = {}
    pending = set(prior)
    try:
        async with asyncio.timeout(timeout_ms / 1000):
            for path, before in prior.items():
                source = f"{agent._contract.task_root}/{path}"
                after = await _output_file_state(agent, environment, source)
                destination = directory / path
                if isinstance(after, str):
                    failures[path] = after
                elif before == after:
                    failures[path] = "capture-failed"
                elif after[0] > min(max_file_bytes, max_total_bytes):
                    failures[path] = "size-limit"
                else:
                    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    boundary = agent._process_boundary
                    staging = f"{boundary.config.control_root}/check-output-{secrets.token_hex(16)}"
                    copied = False
                    try:
                        # Pier changes ownership when it downloads files. Keep the command's workspace intact.
                        await agent._exec(
                            environment,
                            f"umask 077; {shlex.join(['cp', '--', source, staging])}",
                            user="root",
                        )
                        await environment.download_file(staging, destination)
                        copied = destination.stat().st_size == after[0]
                        if copied:
                            max_total_bytes -= after[0]
                    except Exception:
                        pass
                    finally:
                        if not copied:
                            failures[path] = "capture-failed"
                            destination.unlink(missing_ok=True)
                        await asyncio.shield(
                            boundary.remove_control_files(environment, None, staging)
                        )
                pending.remove(path)
    except TimeoutError:
        failures.update((path, "timeout") for path in pending)
    return {"directory": str(directory), "failures": failures}


async def _run_check(
    agent: Any,
    environment: BaseEnvironment,
    request: dict[str, Any],
    run_dir: Path,
    public_env: dict[str, str],
    output_root: Path,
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
    outputs = request.get("outputs")
    prior = {}
    if outputs:
        for item in outputs["paths"]:
            path = _safe_relative(item, "graph check output")
            prior[path] = await _output_file_state(
                agent, environment, f"{contract.task_root}/{path}"
            )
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
        receipt: dict[str, Any] = {
            "id": identifier,
            "exitCode": result.return_code,
            "stdout": (result.stdout or "")[-131072:],
            "stderr": (result.stderr or "")[-131072:],
            "killedBySignal": None,
            "timedOut": timed_out,
        }
        if outputs:
            receipt["outputSnapshot"] = await _snapshot_outputs(
                agent,
                environment,
                output_root / str(identifier),
                prior,
                outputs["maxFileBytes"],
                outputs["maxTotalBytes"],
                outputs.get("timeoutMs", 30_000),
            )
        return receipt
    finally:
        await asyncio.shield(boundary.remove_control_files(environment, wrapper, marker))


async def _run_leaf(
    agent: Any, environment: BaseEnvironment, request: dict[str, Any], instruction: str
) -> dict[str, Any]:
    contract = agent._contract
    if (
        not agent._graph_leaf_dispatch or request.get("id") != 0 or
        request.get("node") != contract.plan["launch"]["graph"]["nodeId"] or
        type(request.get("timeoutMs")) is not int or request["timeoutMs"] <= 0
    ):
        raise CandidateContractError("Pier only admits the signed leaf as the graph's first process")
    process = await agent._prepare_signed_process(environment, instruction, request["timeoutMs"])
    started = time.monotonic()
    boundary = agent._process_boundary
    try:
        result = await agent._execute_signed_process(environment, process)
        timed_out = await boundary.timeout_marker_exists(environment, process.timeout_marker)
        stdout = (result.stdout or "").encode("utf-8")
        stdout_truncated = len(stdout) > 131072
        return {
            "id": request["id"],
            "exitCode": result.return_code,
            "timedOut": timed_out,
            "elapsedMs": int((time.monotonic() - started) * 1000),
            "stdout": None if stdout_truncated else stdout.decode("utf-8"),
            "stdoutDigest": sha256_bytes(stdout),
            "stdoutTruncated": stdout_truncated,
            "stderrDigest": sha256_bytes((result.stderr or "").encode("utf-8")),
        }
    finally:
        try:
            await asyncio.shield(boundary.kill_and_wait(environment))
        finally:
            try:
                await asyncio.shield(agent._remove_instruction_file(environment, process.instruction_path))
            finally:
                await asyncio.shield(boundary.remove_control_files(
                    environment, process.wrapper, process.timeout_marker,
                ))


async def run_graph_in_pier(
    agent: Any,
    environment: BaseEnvironment,
    context: AgentContext,
    *,
    driver: tuple[str, str],
    invocation: bytes,
    trace_run_id: str,
    instruction: str,
) -> None:
    contract = agent._contract
    root = agent.logs_dir.resolve() / "graph-runtime"
    root.mkdir(mode=0o700)
    workspace = root / "workspace-evidence"
    workspace.mkdir(mode=0o700)
    run_dir = root / "run"
    public_env = dict(contract.env)
    # Authored graph checks only receive explicitly admitted public environment values.
    public_env.pop("PATH", None)
    context.metadata = {**agent._identity_metadata(), "termination": {"kind": "running"}}
    started = time.monotonic()
    async with asyncio.timeout(contract.timeout_ms / 1000):
        with (root / "coordinator.stderr").open("wb") as stderr, tempfile.TemporaryDirectory(
            prefix="pier-graph-outputs-"
        ) as output_root:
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

            try:
                await send({
                    "plan": contract.plan,
                    "taskDigest": contract.receipt["benchmark"]["task"]["digest"],
                    "invocation": base64.b64encode(invocation).decode("ascii"),
                    "traceRunId": trace_run_id,
                    "runDir": str(run_dir),
                    "workspace": str(workspace),
                    "publicEnv": public_env,
                    "leaf": {
                        "instructionDigest": contract.instruction.sha256,
                        "instructionByteLength": contract.instruction.byte_length,
                    } if agent._graph_leaf_dispatch else None,
                    "protectedValues": agent._graph_redaction_values(environment),
                })
                record = None
                while line := await process.stdout.readline():
                    message = json.loads(line)
                    if message.get("kind") == "check":
                        # The process wrapper stops every process of this trial's candidate UID.
                        result = await _run_check(
                            agent, environment, message, run_dir, public_env, Path(output_root)
                        )
                        await send(result)
                    elif message.get("kind") == "leaf":
                        result = await _run_leaf(agent, environment, message, instruction)
                        await send(result)
                    elif message.get("kind") == "complete":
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
