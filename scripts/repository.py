"""Maintainer-only repository setup. No CI job calls this operator tool."""
import argparse
import base64
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

TEMPLATE = 'neanderhq/neander-app-starter'
REQUIRED_CHECKS = ['policy', 'app', 'production']
NO_AUTOMATIC_REVIEW_OWNERS = '# Clone repositories intentionally have no automatic review assignments.\n# Keep required CI and pull-request protections; do not add owner rules here.\n'

def validate_no_automatic_review_owners(owners):
    if any(line.strip() and not line.lstrip().startswith('#') for line in owners.splitlines()):
        raise ValueError('Clone CODEOWNERS must contain no active rules: automatic review requests are disabled.')

def gh_api(path, method='GET', payload=None):
    cmd = ['gh', 'api', path, '--method', method]
    if payload is not None: cmd += ['--input', '-']
    r = subprocess.run(cmd, input=json.dumps(payload) if payload is not None else None, text=True, capture_output=True, timeout=45)
    if r.returncode: raise RuntimeError(r.stderr.strip() or 'GitHub request failed; inspect remote state before retrying.')
    return json.loads(r.stdout) if r.stdout.strip() else None

def validate_repo(repo):
    if not re.fullmatch(r'neanderhq/[a-z0-9][a-z0-9-]{1,79}', repo): raise ValueError('Use an explicit neanderhq/lowercase-project-name repository.')

def protection():
    return {
        'required_status_checks': {'strict': True, 'contexts': REQUIRED_CHECKS},
        'enforce_admins': True,
        'required_pull_request_reviews': {'dismiss_stale_reviews': True, 'require_code_owner_reviews': False, 'required_approving_review_count': 0, 'require_last_push_approval': False},
        'restrictions': None, 'allow_force_pushes': False, 'allow_deletions': False,
        'required_conversation_resolution': True,
    }

def starter_snapshot(generated_tree):
    source = gh_api(f'repos/{TEMPLATE}/commits/main')
    if source['commit']['tree']['sha'] != generated_tree:
        raise RuntimeError('Starter changed during generation; preserve the private project and inspect before initialization.')
    return source['sha']

def protect(repo):
    info = gh_api('repos/' + repo)
    if not info['private']: raise ValueError('Setup refuses a public repository.')
    owners_file = gh_api(f'repos/{repo}/contents/.github/CODEOWNERS?ref=main')
    owners = base64.b64decode(owners_file['content']).decode()
    validate_no_automatic_review_owners(owners)
    gh_api(f'repos/{repo}/actions/permissions/workflow', 'PUT', {'default_workflow_permissions':'read','can_approve_pull_request_reviews':False})
    gh_api(f'repos/{repo}/branches/main/protection', 'PUT', protection())
    result = gh_api(f'repos/{repo}/branches/main/protection')
    reviews = result.get('required_pull_request_reviews') or {}
    if (set(result['required_status_checks']['contexts']) != set(REQUIRED_CHECKS)
            or not result['required_status_checks']['strict']
            or not result['enforce_admins']['enabled']
            or reviews.get('require_code_owner_reviews') is not False
            or reviews.get('required_approving_review_count') != 0
            or reviews.get('require_last_push_approval') is not False
            or not result.get('required_conversation_resolution')
            or result.get('allow_force_pushes',{}).get('enabled')
            or result.get('allow_deletions',{}).get('enabled')):
        raise RuntimeError('Protection read-back did not match; do not hand off the project.')
    print(f'{repo}: private; required checks enabled; no independent approval required.')

def create(repo, title):
    validate_repo(repo)
    if repo == TEMPLATE: raise ValueError('The reusable starter already exists.')
    owner, name = repo.split('/')
    # A failed/ambiguous create is never retried automatically. A second create
    # against an existing name fails at GitHub rather than adopting its contents.
    result = gh_api(f'repos/{TEMPLATE}/generate', 'POST', {'owner': owner, 'name': name, 'private': True, 'include_all_branches': False, 'description': title})
    if result.get('full_name') != repo or not result.get('private'):
        raise RuntimeError('Creation did not confirm the requested private identity; stop and inspect.')
    print(f'Created PRIVATE {repo}. If a later step fails, preserve it and finish setup; do not regenerate.')
    with tempfile.TemporaryDirectory(prefix='neander-project-init-') as temp:
        root = Path(temp) / name
        subprocess.run(['gh','repo','clone',repo,str(root)],check=True,timeout=60)
        config = {'slug': name, 'name': title, 'lifecycle': 'in_development', 'initialRepositoryVisibility': 'private', 'deliveryAccepted': False, 'publicReleaseApproved': False}
        (root/'project.json').write_text(json.dumps(config,indent=2)+'\n')
        (root/'.github/CODEOWNERS').write_text(NO_AUTOMATIC_REVIEW_OWNERS)
        package = json.loads((root/'package.json').read_text()); package['name']=name
        (root/'package.json').write_text(json.dumps(package,indent=2)+'\n')
        generated_tree = subprocess.check_output(['git','-C',str(root),'rev-parse','HEAD^{tree}'],text=True).strip()
        provenance = {'starter_repository': TEMPLATE, 'starter_commit': starter_snapshot(generated_tree)}
        (root/'docs/starter-provenance.json').write_text(json.dumps(provenance,indent=2)+'\n')
        for cmd in [['git','add','project.json','package.json','.github/CODEOWNERS','docs/starter-provenance.json'],['git','commit','-m','Initialize private freelancer project'],['git','push','origin','HEAD:main']]:
            subprocess.run(cmd,cwd=root,check=True,timeout=60)
    protect(repo)
    print('Before freelancer access: write full scope, verify all CI jobs and Neander repository connection. Automatic review assignments are disabled. No collaborators were invited.')

def publish(repo, accepted_sha, approval_reference, confirmation):
    validate_repo(repo)
    if confirmation != repo: raise ValueError('--confirm-public must exactly match the repository.')
    info = gh_api('repos/'+repo)
    if repo == TEMPLATE or info.get('is_template'): raise ValueError('The reusable starter must remain private.')
    if not info['private']: raise ValueError('Repository is already public; no visibility change made.')
    branch = gh_api(f'repos/{repo}/branches/main'); head = branch['commit']['sha']
    if head != accepted_sha: raise ValueError('main differs from the explicitly accepted SHA; review again.')
    blob = gh_api(f'repos/{repo}/contents/project.json?ref={head}')
    config = json.loads(base64.b64decode(blob['content']))
    if not (config.get('deliveryAccepted') is True and config.get('publicReleaseApproved') is True and config.get('acceptanceReference') == approval_reference and approval_reference.strip()):
        raise ValueError('Maintainer-reviewed project.json must record acceptance, separate public-release approval and matching approval reference.')
    checks = gh_api(f'repos/{repo}/commits/{head}/check-runs?per_page=100')
    if checks['total_count'] > 100: raise ValueError('Check pagination required; verify manually before publication.')
    # Newest attempt for each name is authoritative; never accept an older pass.
    latest = {}
    for check in sorted(checks['check_runs'],key=lambda x:x['id'],reverse=True): latest.setdefault(check['name'],check)
    if any(latest.get(name,{}).get('conclusion') != 'success' for name in REQUIRED_CHECKS): raise ValueError('All required checks must succeed on the exact accepted SHA.')
    # The LICENSE and disclosure checks are deliberately explicit operator work.
    gh_api(f'repos/{repo}/contents/LICENSE?ref={head}')
    # Re-read immediately before this single visibility mutation.
    if gh_api(f'repos/{repo}/branches/main')['commit']['sha'] != head: raise ValueError('main changed during verification; stop.')
    gh_api('repos/'+repo, 'PATCH', {'visibility':'public'})
    if gh_api('repos/'+repo)['private']: raise RuntimeError('Public visibility not verified; inspect before retrying.')
    print(f'{repo}: public at accepted SHA {head}. No template-catalog registration or cloud deployment performed.')

def main():
    parser=argparse.ArgumentParser(description=__doc__);sub=parser.add_subparsers(dest='action',required=True)
    p=sub.add_parser('create');p.add_argument('--repo',required=True);p.add_argument('--title',required=True)
    p=sub.add_parser('protect');p.add_argument('--repo',required=True)
    p=sub.add_parser('publish');p.add_argument('--repo',required=True);p.add_argument('--accepted-sha',required=True);p.add_argument('--approval-reference',required=True);p.add_argument('--confirm-public',required=True)
    args=parser.parse_args();validate_repo(args.repo)
    if args.action=='create':create(args.repo,args.title)
    elif args.action=='protect':protect(args.repo)
    else:publish(args.repo,args.accepted_sha,args.approval_reference,args.confirm_public)

if __name__=='__main__':
    try:main()
    except (RuntimeError,ValueError,subprocess.SubprocessError) as error:sys.exit(str(error))
