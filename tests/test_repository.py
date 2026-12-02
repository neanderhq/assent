import base64
import copy
import importlib.util
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('repository',ROOT/'scripts/repository.py');repo=importlib.util.module_from_spec(spec);spec.loader.exec_module(repo)

class Policy(unittest.TestCase):
    def test_provenance_records_source_commit_and_rejects_changed_template(self):
        source={'sha':'a'*40,'commit':{'tree':{'sha':'b'*40}}}
        with patch.object(repo,'gh_api',return_value=source):
            self.assertEqual(repo.starter_snapshot('b'*40),'a'*40)
            with self.assertRaises(RuntimeError):repo.starter_snapshot('c'*40)

    def test_repository_privacy_policy(self):
        config=json.loads((ROOT/'project.json').read_text())
        self.assertEqual(config['initialRepositoryVisibility'],'private')
        if os.environ.get('REPOSITORY_PRIVATE')=='false':
            self.assertNotEqual(config['lifecycle'],'starter','Reusable starter must remain private')
            self.assertTrue(config['deliveryAccepted'] and config['publicReleaseApproved'])
            self.assertTrue(config.get('acceptanceReference','').strip())

    def test_create_requires_private_even_before_later_setup(self):
        calls=[]
        def api(path,method='GET',payload=None):
            calls.append((path,method,payload))
            return {'full_name':'neanderhq/example-project','private':False}
        with patch.object(repo,'gh_api',api),self.assertRaises(RuntimeError):repo.create('neanderhq/example-project','Example')
        self.assertEqual(len(calls),1)
        self.assertIs(calls[0][2]['private'],True)

    def test_protection_enforces_checks_and_admins_without_independent_approval(self):
        policy=repo.protection()
        self.assertEqual(set(policy['required_status_checks']['contexts']),{'policy','app','production'})
        self.assertTrue(policy['required_status_checks']['strict'])
        self.assertTrue(policy['enforce_admins'])
        self.assertEqual(policy['required_pull_request_reviews']['required_approving_review_count'],0)
        self.assertFalse(policy['required_pull_request_reviews']['require_code_owner_reviews'])
        self.assertFalse(policy['required_pull_request_reviews']['require_last_push_approval'])
        self.assertTrue(policy['required_conversation_resolution'])
        self.assertFalse(policy['allow_force_pushes'])
        self.assertFalse(policy['allow_deletions'])

    def test_setup_accepts_zero_approval_readback_and_rejects_restored_gates(self):
        target='neanderhq/example-project'
        valid={
            'required_status_checks':{'contexts':repo.REQUIRED_CHECKS,'strict':True},
            'enforce_admins':{'enabled':True},
            'required_pull_request_reviews':{
                'required_approving_review_count':0,
                'require_code_owner_reviews':False,
                'require_last_push_approval':False,
            },
            'required_conversation_resolution':True,
            'allow_force_pushes':{'enabled':False},
            'allow_deletions':{'enabled':False},
        }
        result=copy.deepcopy(valid)
        writes=[]
        def api(path,method='GET',payload=None):
            if method!='GET':writes.append((path,payload));return None
            if path==f'repos/{target}':return {'private':True}
            if '/contents/.github/CODEOWNERS' in path:return {'content':base64.b64encode(repo.NO_AUTOMATIC_REVIEW_OWNERS.encode()).decode()}
            if path.endswith('/protection'):return result
            raise AssertionError(path)
        with patch.object(repo,'gh_api',api):
            repo.protect(target)
            applied=next(payload for path,payload in writes if path.endswith('/protection'))
            self.assertEqual(applied['required_pull_request_reviews']['required_approving_review_count'],0)
            for key,value in [('required_approving_review_count',1),('require_code_owner_reviews',True),('require_last_push_approval',True)]:
                with self.subTest(restored_gate=key):
                    result=copy.deepcopy(valid)
                    result['required_pull_request_reviews'][key]=value
                    with self.assertRaises(RuntimeError):repo.protect(target)
            for key in ['required_pull_request_reviews','required_conversation_resolution']:
                with self.subTest(missing_protection=key):
                    result=copy.deepcopy(valid)
                    result.pop(key)
                    with self.assertRaises(RuntimeError):repo.protect(target)
            result=copy.deepcopy(valid)
            result['required_status_checks']['contexts']=['policy','app']
            with self.assertRaises(RuntimeError):repo.protect(target)

    def test_starter_can_never_be_made_public(self):
        with patch.object(repo,'gh_api',return_value={'private':True,'is_template':True}),self.assertRaises(ValueError):repo.publish(repo.TEMPLATE,'a'*40,'approved',repo.TEMPLATE)

    def test_publish_denies_changed_commit_missing_acceptance_and_failed_retry(self):
        sha='a'*40;target='neanderhq/example-project'
        config={'deliveryAccepted':True,'publicReleaseApproved':True,'acceptanceReference':'user-approval'}
        checks=[{'id':n,'name':name,'conclusion':'success'} for n,name in enumerate(repo.REQUIRED_CHECKS)]
        mutations=[]
        def api(path,method='GET',payload=None):
            if method!='GET':mutations.append((path,payload));raise AssertionError('Forbidden publication')
            if '/branches/' in path:return {'commit':{'sha':sha}}
            if '/contents/project.json' in path:return {'content':base64.b64encode(json.dumps(config).encode()).decode()}
            if '/check-runs' in path:return {'total_count':len(checks),'check_runs':checks}
            return {'private':True,'is_template':False}
        with patch.object(repo,'gh_api',api):
            with self.assertRaises(ValueError):repo.publish(target,'b'*40,'user-approval',target)
            config['deliveryAccepted']=False
            with self.assertRaises(ValueError):repo.publish(target,sha,'user-approval',target)
            config['deliveryAccepted']=True;checks.append({'id':100,'name':'production','conclusion':'failure'})
            with self.assertRaises(ValueError):repo.publish(target,sha,'user-approval',target)
        self.assertEqual(mutations,[])

    def test_workflow_and_codeowners_are_present(self):
        workflow=(ROOT/'.github/workflows/check.yml').read_text()
        for name in repo.REQUIRED_CHECKS:self.assertIn('  '+name+':',workflow)
        self.assertIn('contents: read',workflow)
        self.assertNotIn('pull_request_target',workflow)
        repo.validate_no_automatic_review_owners((ROOT/'.github/CODEOWNERS').read_text())

    def test_setup_rejects_automatic_review_assignments_before_settings_writes(self):
        for owners in ['* @sourabhagrawal\n', '*.py @neanderhq/reviewers\n', '* owner@example.com\n']:
            with self.subTest(owners=owners), self.assertRaises(ValueError):
                repo.validate_no_automatic_review_owners(owners)
        repo.validate_no_automatic_review_owners(repo.NO_AUTOMATIC_REVIEW_OWNERS)
        repo.validate_no_automatic_review_owners('  # No owners\n\n')

if __name__=='__main__':unittest.main()
