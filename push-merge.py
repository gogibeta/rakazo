#!/usr/bin/env python3
"""Push a merge commit to a PR branch via the Git Data API.

Usage: push-merge.py <branch> <remote-branch-head-sha> <main-sha> <local-tree-ref> <message>

Creates a tree = local tree (verified by SHA), a merge commit with parents
[remote-branch-head, main], and fast-forwards the branch ref to it.
"""
import importlib.util, urllib.request, urllib.error, json, base64, subprocess, pathlib, sys

spec = importlib.util.spec_from_file_location(
    'gh', '/home/hatch/workspace/custom-connectors/custom.github/bin/github_api.py')
gh = importlib.util.module_from_spec(spec); spec.loader.exec_module(gh)

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k): return None

opener = urllib.request.build_opener(NoRedirect())

def api(method, path, data=None):
    req = gh.build_request(method, path, [], json.dumps(data) if data is not None else None)
    try:
        with opener.open(req, timeout=180) as r: return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        print('HTTP', e.code, method, path, e.read().decode()[:400]); raise

branch, remote_head, main_sha, local_ref, message = sys.argv[1:6]
repo = '/repos/gogibeta/rakazo'

ref = api('GET', f'{repo}/git/ref/heads/{branch}')
assert ref['object']['sha'] == remote_head, (ref['object']['sha'], remote_head)

local_tree = subprocess.check_output(['git', 'rev-parse', f'{local_ref}^{{tree}}'], text=True).strip()
base_tree = subprocess.check_output(['git', 'rev-parse', f'{main_sha}^{{tree}}'], text=True).strip()

changed = subprocess.check_output(
    ['git', 'diff', '--name-only', main_sha, local_ref], text=True).split()
deleted = subprocess.check_output(
    ['git', 'diff', '--name-only', '--diff-filter=D', main_sha, local_ref], text=True).split()

tree = []
for f in changed:
    if f in deleted:
        tree.append({'path': f, 'mode': '100644', 'type': 'blob', 'sha': None})
        print(f, 'DELETE')
        continue
    blob = api('POST', f'{repo}/git/blobs',
               {'content': base64.b64encode(pathlib.Path(f).read_bytes()).decode(),
                'encoding': 'base64'})
    mode = subprocess.check_output(['git', 'ls-files', '-s', f], text=True).split()[0]
    tree.append({'path': f, 'mode': mode, 'type': 'blob', 'sha': blob['sha']})
    print(f, blob['sha'][:10])

new_tree = api('POST', f'{repo}/git/trees', {'base_tree': base_tree, 'tree': tree})
assert new_tree['sha'] == local_tree, (new_tree['sha'], local_tree)
print('tree verified', new_tree['sha'])

ident = {'name': 'gogibeta', 'email': '129789993+gogibeta@users.noreply.github.com'}
commit = api('POST', f'{repo}/git/commits',
             {'message': message, 'tree': new_tree['sha'],
              'parents': [remote_head, main_sha], 'author': ident, 'committer': ident})
print('merge commit', commit['sha'])
api('PATCH', f'{repo}/git/refs/heads/{branch}', {'sha': commit['sha'], 'force': False})
print('ref updated', branch, commit['sha'])
