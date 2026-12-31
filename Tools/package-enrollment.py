"""Build a standalone administrator handoff or a separate read-only reviewer."""
import argparse
import json
import pprint
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('template', type=Path)
parser.add_argument('output', type=Path)
parser.add_argument('--review-only', action='store_true')
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent
shared = (root/'.github/scripts/infrastructure.py').read_text().split('def validate_infra(',1)[0]
admin = (root/'Tools/enroll-foundation.py').read_text()
body = json.loads(args.template.read_text())
entry = 'PROPOSAL = '+pprint.pformat(body, width=112, sort_dicts=False)+'\n'
source = shared+entry+'\n'+admin
context = {'__name__':'offline_check'}
exec(compile(source,'enrollment','exec'), context)
context['verify_transition'](body)
if args.review_only:
    # Exclude the preview/execute helpers, enrollment prompt and embedded
    # template. Check the live preview against this exact approved fingerprint.
    reads = shared[shared.index('import hashlib'):shared.index('def preview(')]
    checks = admin[admin.index('PHASE1 ='):admin.index('def enroll(')]
    digest = context['fingerprint'](body)
    source = ('"""Read-only verification of an existing TellTail enrollment change set."""\n'
              + reads + checks + f'PROPOSAL_SHA256 = "{digest}"\n\n'
              + (root/'Tools/review-enrollment.py').read_text())
    compile(source, 'review-only', 'exec')
args.output.write_text(source)

