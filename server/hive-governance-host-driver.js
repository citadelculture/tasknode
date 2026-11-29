// The program that runs on each rented GPU host for the life of a governance session.
// It keeps asking Task Node for the next turn, hands each one to the warm DeepInfer engine,
// and uploads the 4 rank receipts. It never ends the engine after an answer: only a stop
// from Task Node, the lease deadline, or a dead engine ends the session.

export const GOVERNANCE_QUESTION_MAX_CHARS = 200_000;

export const GOVERNANCE_HOST_DRIVER_PY = String.raw`import json, os, pathlib, sys, time, urllib.error, urllib.request

ROOT = pathlib.Path('/workspace/trial')
RUN_ID = os.environ['GOV_RUN_ID']
ROLE = os.environ['GOV_ROLE']
BASE = os.environ['GOV_BASE_URL']
TOKEN = os.environ['GOV_HOST_TOKEN']
ENGINE_PID = int(os.environ.get('ENGINE_PID') or 0)


def call(path, body=None, timeout=60):
    url = f"{BASE}/api/hive/governance/runs/{RUN_ID}/{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method='POST' if data is not None else 'GET',
                                 headers={'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def event(stage, detail=''):
    try:
        call('host-event', {'role': ROLE, 'stage': stage, 'detail': str(detail)[:380]}, 25)
    except Exception as exc:
        print('host-event error:', exc, flush=True)


def engine_alive():
    return ENGINE_PID == 0 or pathlib.Path('/proc', str(ENGINE_PID)).exists()


def engine_ready():
    return all((ROOT / 'evidence' / f'ready-rank{i}.json').exists() for i in range(4))


def engine_tail():
    for name in ('ready-engine-restart.log', 'ready-engine.log'):
        p = ROOT / 'evidence' / name
        if p.exists():
            return p.read_text(errors='replace')[-300:]
    return ''


def post_with_retry(body):
    for attempt in range(8):
        try:
            return call('receipts', body, 120)
        except urllib.error.HTTPError as exc:
            if exc.code in (404, 409):
                return {'ok': False, 'code': exc.code}
            print('receipts upload error:', exc, flush=True)
        except Exception as exc:
            print('receipts upload error:', exc, flush=True)
        time.sleep(5 + attempt * 5)
    return {'ok': False}


def answer(turn):
    tid = turn['turn_id']
    qdir = ROOT / 'evidence' / 'questions' / tid
    edir = ROOT / 'evidence' / 'command-errors'
    ranks = [qdir / f'rank{i}.json' for i in range(4)]
    cmd = ROOT / 'commands' / f'{tid}.json'
    if not cmd.exists() and not all(p.exists() for p in ranks):
        tmp = cmd.with_suffix('.tmp')
        tmp.write_text(json.dumps({'round': tid, 'mode': 'question', 'question': turn['question_prompt']}))
        tmp.rename(cmd)
    event('running', f"Answering turn {turn.get('seq')}")
    while True:
        if all(p.exists() for p in ranks):
            break
        errs = [edir / f'{tid}-rank{i}.json' for i in range(4) if (edir / f'{tid}-rank{i}.json').exists()]
        if errs:
            msg = json.loads(errs[0].read_text()).get('error', 'command_error')
            post_with_retry({'role': ROLE, 'turnId': tid, 'stage': 'turn_error', 'detail': str(msg)[:380]})
            return
        if not engine_alive():
            event('error', 'engine exited while answering: ' + engine_tail())
            sys.exit(1)
        if (ROOT / 'stop').exists():
            return
        time.sleep(2)
    time.sleep(1)
    receipts = {f'rank{i}': json.loads(ranks[i].read_text()) for i in range(4)}
    host = json.loads((ROOT / 'host-identity.json').read_text())
    # One rank per request: a receipt carries every prompt token, and the four together
    # can exceed the size the server accepts for a single request body.
    for i in range(4):
        result = post_with_retry({'role': ROLE, 'turnId': tid, 'host': host, 'receipts': {f'rank{i}': receipts[f'rank{i}']}})
        print('uploaded', tid, f'rank{i}', result, flush=True)
        if not result.get('ok'):
            # Say so in chat instead of leaving the question unanswered.
            post_with_retry({'role': ROLE, 'turnId': tid, 'stage': 'turn_error', 'detail': 'the answer could not be uploaded'})
            return


def main():
    done = set()
    last_ready = 0.0
    while True:
        if not engine_alive():
            event('error', 'engine exited: ' + engine_tail())
            sys.exit(1)
        try:
            packet = call('packet', timeout=30)
        except urllib.error.HTTPError as exc:
            if exc.code == 409:
                (ROOT / 'stop').write_text('stop')
                return
            time.sleep(5)
            continue
        except Exception:
            time.sleep(5)
            continue
        if packet.get('stop'):
            (ROOT / 'stop').write_text('stop')
            return
        deadline = int(packet.get('deadline_unix') or 0)
        if deadline > 0:
            (ROOT / 'lease.json').write_text(json.dumps({'deadline': deadline}))
        pending = [t for t in packet.get('turns', []) if t.get('status') == 'pending' and t['turn_id'] not in done]
        if pending and engine_ready():
            answer(pending[0])
            done.add(pending[0]['turn_id'])
            last_ready = 0.0
            continue
        if not pending and engine_ready() and time.time() - last_ready > 45:
            event('ready', 'Model loaded; waiting for the next question')
            last_ready = time.time()
        time.sleep(3)


main()
`;
