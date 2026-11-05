import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const compiled = ts.transpileModule(readFileSync('src/app/(app)/more.tsx', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function menu(session) {
  const exports = {};
  const element = (type, props) => ({ type, props });
  const modules = {
    'react/jsx-runtime': { jsx: element, jsxs: element },
    'react-native': { ScrollView: 'ScrollView', View: 'View' },
    'expo-status-bar': { StatusBar: 'StatusBar' },
    '@/components/homes/handoff': { SettingsList: 'SettingsList' },
    '@/lib/auth/local-session': { useLocalAuth: () => ({ session }) },
  };
  vm.runInNewContext(compiled, { exports, require: name => { assert.ok(modules[name], name); return modules[name]; } });
  const pending = [exports.default()];
  while (pending.length) {
    const node = pending.pop();
    if (node?.type === 'SettingsList') return node.props.items;
    pending.push(...[node?.props?.children].flat(Infinity).filter(value => value && typeof value === 'object'));
  }
  throw new Error('More did not render its visible settings menu.');
}

test('each authorised staff role can discover Staff tools from More', () => {
  for (const staffRole of ['support_admin', 'ops_admin', 'super_admin']) {
    assert.equal(menu({ isStaff: true, staffRole }).find(item => item.label === 'Staff tools')?.route, '/homes/staff-operations');
  }
});

test('ordinary and signed-out participants are not offered Staff tools', () => {
  for (const session of [null, { isStaff: false }, { isStaff: true, staffRole: null }]) {
    assert.equal(menu(session).some(item => item.label === 'Staff tools'), false);
  }
});

test('an empty inspection entry opens real recovery and existing-request screens', () => {
  const exports = {};
  const pushed = [];
  const element = (type, props) => ({ type, props });
  const modules = {
    react: { useMemo: callback => callback() },
    'react/jsx-runtime': { jsx: element, jsxs: element },
    'react-native': { ScrollView: 'ScrollView', View: 'View', RefreshControl: 'RefreshControl', Pressable: 'Pressable' },
    'expo-router': { useLocalSearchParams: () => ({}), useRouter: () => ({ push: route => pushed.push(route) }) },
    'expo-status-bar': { StatusBar: 'StatusBar' },
    '@/components/homes/handoff': { IconTile: 'IconTile', ListGroup: 'ListGroup' },
    '@/components/ui': { Button: 'Button', Text: 'Text', Skeleton: 'Skeleton', Icon: 'Icon' },
    '@/features/homes/listings/use-homes-listings': { useMyListings: () => ({ data: [], loading: false }) },
    '@/features/homes/trust-flow': { PageHeading: 'PageHeading' },
  };
  const source = ts.transpileModule(readFileSync('src/app/homes/inspection-trust/index.tsx', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  vm.runInNewContext(source, { exports, require: name => { assert.ok(modules[name], name); return modules[name]; } });
  const pending = [exports.default()];
  const buttons = [];
  while (pending.length) {
    const node = pending.pop();
    if (node?.type === 'Button') buttons.push(node.props);
    pending.push(...[node?.props?.children].flat(Infinity).filter(value => value && typeof value === 'object'));
  }
  assert.equal(buttons.some(button => button.title === 'See inspection agents'), false);
  buttons.find(button => button.title === 'My inspections').onPress();
  buttons.find(button => button.title === 'See matches').onPress();
  assert.deepEqual(pushed, ['/homes/inspection-trust/requests', '/homes/search-agent/matches']);
});

test('the routed staff hub offers only the tools allowed by the server capability', () => {
  const names = ['CountBadge', 'ErrorBanner', 'PageHeading', 'SkeletonRows', 'StaffGate', 'StaffRow', 'TrustIcon'];
  for (const [allowed, expected] of [
    [['canReviewAbuseReports', 'canViewAuditHistory'], ['Abuse review', 'Activity history', 'Mover thank-you review']],
    [['canManageInspections'], ['Inspection operations']],
    [['canManageLaunchControls'], ['Launch controls']],
    [[], []],
  ]) {
    const exports = {};
    const element = (type, props) => ({ type, props });
    const modules = {
      'react/jsx-runtime': { jsx: element, jsxs: element },
      'react-native': { ScrollView: 'ScrollView', View: 'View', RefreshControl: 'RefreshControl' },
      'expo-router': { useRouter: () => ({ push() {} }) },
      '@/components/homes/handoff': { ListGroup: 'ListGroup' },
      '@/features/homes/staff-operations/api': { staffApi: {} },
      '@/features/homes/trust-flow': {
        ...Object.fromEntries(names.map(name => [name, name])),
        useStaffBack: () => () => {},
        useStaffResource: () => ({ data: { capability: Object.fromEntries(allowed.map(name => [name, true])), listings: [], abuseReports: [], inspectionRequests: [], launchControls: { approvedTesters: [] } }, loading: false }),
      },
    };
    const code = ts.transpileModule(readFileSync('src/features/homes/staff-operations/screens/hub.tsx', 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    vm.runInNewContext(code, { exports, require: name => { assert.ok(modules[name], name); return modules[name]; } });
    const pending = [exports.default()];
    const titles = [];
    while (pending.length) {
      const node = pending.pop();
      if (node?.type === 'StaffRow') titles.push(node.props.title);
      pending.push(...[node?.props?.children].flat(Infinity).filter(value => value && typeof value === 'object'));
    }
    assert.deepEqual(titles.sort(), [...expected].sort());
  }
});
