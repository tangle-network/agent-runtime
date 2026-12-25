"""Harvey LAB's own `lab_core.harness.run`, with one wait lengthened: how long its sandbox container may take to start.

The publisher gives `podman run -d` 30 seconds. A host with busy disks needs longer: both starts of the 17.0.0 release check
missed it on one, and the task failed before its first model call. A start gets START_SECONDS here. Tasks, prompts, tools,
every other limit and the agent loop stay the publisher's code.

Usage, from the Harvey LAB checkout: uv run python harvey-lab-harness.py <harness.run arguments>
"""
import runpy
import subprocess

START_SECONDS = 300
publisher_run = subprocess.run


def run(command, *args, timeout=None, **kwargs):
    if timeout is not None and isinstance(command, list) and command[:3] == ['podman', 'run', '-d']:
        timeout = max(timeout, START_SECONDS)
    return publisher_run(command, *args, timeout=timeout, **kwargs)


subprocess.run = run
runpy.run_module('lab_core.harness.run', run_name='__main__')
