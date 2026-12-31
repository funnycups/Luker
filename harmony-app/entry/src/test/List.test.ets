import crashSummaryTest from './CrashSummary.test';
import fileSelectionPlannerTest from './FileSelectionPlanner.test';
import backendEntryParamsTest from './BackendEntryParams.test';
import externalLinkPolicyTest from './ExternalLinkPolicy.test';
import endpointUrlTest from './EndpointUrl.test';
import endpointFailureTest from './EndpointFailure.test';
import httpAuthTest from './HttpAuth.test';
import webRecoveryStateTest from './WebRecoveryState.test';
import safeAreaPolicyTest from './SafeAreaPolicy.test';
import litePolicyTest from './LitePolicy.test';
import mediaPermissionPolicyTest from './MediaPermissionPolicy.test';
import nativeHealthStoreTest from './NativeHealthStore.test';
import bridgeSecurityPolicyTest from './BridgeSecurityPolicy.test';

export default function testsuite(): void {
  crashSummaryTest();
  fileSelectionPlannerTest();
  backendEntryParamsTest();
  externalLinkPolicyTest();
  endpointUrlTest();
  endpointFailureTest();
  httpAuthTest();
  webRecoveryStateTest();
  safeAreaPolicyTest();
  litePolicyTest();
  mediaPermissionPolicyTest();
  nativeHealthStoreTest();
  bridgeSecurityPolicyTest();
}
