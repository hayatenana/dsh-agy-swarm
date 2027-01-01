#!/usr/bin/env python3
"""Isolated self-check for the whale-pod-v2 plugin prototype.

Runs syntax checks on every modified/added JS module, then runs the offline Node
test suite (tests/v2-check.mjs) which exercises trigger words, coordinator
proactive board opening, stable system prompt text, failure notices/retries,
and preset loading/injection. Prints PLUGIN_V2_OK on success; exits non-zero on
any failure.
"""
import json
import pathlib
import subprocess
import sys

HERE = pathlib.Path(__file__).resolve().parent

REQUIRED = [
    'index.js', 'src/auto.js', 'src/prompt.js', 'src/policy.js', 'src/presets.js',
    'src/failure.js', 'src/tools.js', 'src/runtime.js', 'src/options.js', 'src/config.js',
    'src/board.js', 'tests/v2-check.mjs', 'tests/fixtures/presets.fixture.json',
    'tests/stubs/dsh-tools.mjs', 'tests/stubs/dsh-llm.mjs',
]

JS_FILES = [
    'index.js', 'src/auto.js', 'src/prompt.js', 'src/policy.js', 'src/presets.js',
    'src/failure.js', 'src/tools.js', 'src/runtime.js', 'src/options.js', 'src/config.js',
    'src/board.js', 'src/remote.js', 'src/scheduler.js', 'src/delivery.js',
]

failures = []


def fail(message):
    failures.append(message)
    print('FAIL ' + message)


def ok(message):
    print('PASS ' + message)


def run(cmd):
    return subprocess.run(cmd, cwd=str(HERE), capture_output=True, text=True,
                          encoding='utf-8', errors='replace')


# 1) required files
for rel in REQUIRED:
    if (HERE / rel).is_file():
        ok('file exists: ' + rel)
    else:
        fail('missing required file: ' + rel)

# 2) trigger words present in auto.js and presets.json (if available)
auto_text = (HERE / 'src' / 'auto.js').read_text(encoding='utf-8') if (HERE / 'src' / 'auto.js').is_file() else ''
for word in ['鲸群出动', '出动鲸群', '派sub', '派个sub']:
    if word in auto_text:
        ok('trigger word present in src/auto.js: ' + word)
    else:
        fail('trigger word missing in src/auto.js: ' + word)
presets_file = HERE.parent / 'presets' / 'presets.json'
if presets_file.is_file():
    try:
        data = json.loads(presets_file.read_text(encoding='utf-8'))
        roles = data.get('roles') or []
        ids = [r.get('id') for r in roles if isinstance(r, dict)]
        if len(roles) >= 1 and 'developer' in ids:
            ok('external presets.json readable: %s (%d roles)' % (presets_file, len(roles)))
        else:
            fail('external presets.json has no usable roles')
    except Exception as exc:
        fail('external presets.json unreadable: %s' % exc)
else:
    print('INFO external presets.json not present (tests use fixture): %s' % presets_file)

# 3) node syntax checks
node = 'node'
for rel in JS_FILES:
    path = HERE / rel
    if not path.is_file():
        fail('syntax check skipped, missing: ' + rel)
        continue
    proc = run([node, '--check', str(path)])
    if proc.returncode == 0:
        ok('node --check: ' + rel)
    else:
        fail('node --check failed for %s: %s' % (rel, (proc.stderr or proc.stdout).strip()[:400]))

# 4) offline behavioural test suite
proc = run([node, str(HERE / 'tests' / 'v2-check.mjs')])
output = (proc.stdout or '') + (proc.stderr or '')
print('----- tests/v2-check.mjs output -----')
print(output.rstrip())
print('----- end tests output -----')
if proc.returncode != 0:
    fail('tests/v2-check.mjs exited %d' % proc.returncode)
elif 'V2_CHECKS_OK' not in output:
    fail('tests/v2-check.mjs did not print V2_CHECKS_OK')
else:
    ok('tests/v2-check.mjs passed (V2_CHECKS_OK)')

# 5) index.js wiring sanity
index_text = (HERE / 'index.js').read_text(encoding='utf-8') if (HERE / 'index.js').is_file() else ''
for needle, label in [
    ('rt.noteUserMessage(session, event.data)', 'index.js records latest user message'),
    ('presets_file:', 'index.js Config exposes presets_file'),
    ("ctx.commands.register({ name: 'swarm'", 'index.js keeps /swarm manual command'),
]:
    if needle in index_text:
        ok(label)
    else:
        fail('index.js missing: ' + label)

# 6) mode switch wiring sanity
tools_text = (HERE / 'src' / 'tools.js').read_text(encoding='utf-8') if (HERE / 'src' / 'tools.js').is_file() else ''
for needle, label in [
    ("register('swarm_mode'", 'src/tools.js registers swarm_mode tool'),
    ('mode.save(', 'src/tools.js saves the switch via mode.save'),
    ("if (name === 'swarm_mode') return isRootLead(agent)", 'swarm_mode stays visible to the root lead when mode is off'),
]:
    if needle in tools_text:
        ok(label)
    else:
        fail('src/tools.js missing: ' + label)
if 'this.mode?.enabled(agent.session) === true' in auto_text:
    ok('src/auto.js gates trigger-word start on mode enabled')
else:
    fail('src/auto.js missing mode gate for trigger-word start')
if "'prompt', () => true)" in auto_text:
    fail('src/auto.js still opens trigger-word boards unconditionally (canStart = () => true)')
else:
    ok('src/auto.js no longer ignores mode on trigger-word start')

if failures:
    print('')
    print('PLUGIN_V2_FAILED: %d check(s) failed' % len(failures))
    sys.exit(1)
print('')
print('PLUGIN_V2_OK')
