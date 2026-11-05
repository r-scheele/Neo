const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function screenHarness(screen, params = {}, openURL = async () => {}) {
  const state = [];
  const challenges = [];
  const verifications = [];
  const pushed = [];
  let cursor;
  const exports = {};
  const component = (type, props) => ({ type, props });
  const modules = {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial;
        return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
      },
      useEffect() {},
    },
    'react/jsx-runtime': { jsx: component, jsxs: component },
    'react-native': { Linking: { openURL }, View: 'View', Pressable: 'Pressable' },
    'expo-router': {
      useRouter: () => ({ push: route => pushed.push(route), canGoBack: () => true, back() {}, replace() {} }),
      useLocalSearchParams: () => params,
      Redirect: 'Redirect',
    },
    '@/lib/auth/local-session': {
      useLocalAuth: () => ({
        requestWhatsAppChallenge: async phone => {
          challenges.push(phone);
          return { challengeId: 'own-challenge', maskedPhone: '•••• 1001', verificationCodePreview: '246810' };
        },
        verifyWhatsAppChallenge: async input => { verifications.push(input); },
      }),
    },
    '@/features/homes/entry-flow/auth-errors': { signInFailure: () => ({}), verifyFailure: () => ({}), resendFailure: () => ({}) },
  };
  for (const [path, names] of [
    ['@/components/ui', ['Button', 'Text']],
    ['@/features/homes/entry-flow/auth-scaffold', ['AuthScaffold', 'AuthLink', 'FieldError']],
    ['@/features/homes/entry-flow/entry-field', ['EntryField']],
    ['@/features/homes/entry-flow/otp-input', ['OtpInput']],
  ]) modules[path] = Object.fromEntries(names.map(name => [name, name]));
  const compiled = ts.transpileModule(fs.readFileSync(`src/app/(auth)/${screen}.tsx`, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  vm.runInNewContext(compiled, { exports, setTimeout, clearTimeout, require: name => {
    assert.ok(modules[name], 'Unexpected import ' + name);
    return modules[name];
  } });
  function render() {
    cursor = 0;
    const nodes = [];
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(visit);
      nodes.push(node);
      visit(node.props?.children);
      visit(node.props?.footer);
    }
    visit(exports.default());
    return (type, key, value) => nodes.find(node => node.type === type && (key === undefined || node.props[key] === value))?.props;
  }
  return { render, challenges, verifications, pushed };
}

test('new accounts enter the same canonical phone verification flow', () => {
  assert.equal(screenHarness('sign-up').render()('Redirect').href, '/sign-in');
  assert.match(screenHarness('sign-in').render()('AuthScaffold').body, /create or open/);
});

test('phone entry validates a Nigerian number and carries the challenge to the code screen', async () => {
  const h = screenHarness('sign-in');
  h.render()('Button', 'title', 'Send code').onPress();
  assert.equal(h.challenges.length, 0);
  h.render()('EntryField', 'label', 'WhatsApp number').onChangeText('+234 800 000 1001');
  h.render()('Button', 'title', 'Send code').onPress();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.challenges[0], '2348000001001');
  assert.equal(h.pushed[0].pathname, '/verify');
  assert.equal(h.pushed[0].params.challengeId, 'own-challenge');
  assert.equal(h.pushed[0].params.preview, '246810');
});

test('failed WhatsApp handoff preserves the current code and verification challenge', async () => {
  const opened = [];
  const h = screenHarness('verify', { challengeId: 'own-challenge', phone: '08000001001', preview: '246810' }, async url => {
    opened.push(url); throw new Error('App unavailable');
  });
  h.render()('Button', 'title', 'Open WhatsApp').onPress();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened.join(), 'whatsapp://');
  assert.match(h.render()('AuthScaffold').notice, /return here with the code/);
  assert.equal(h.render()('OtpInput').value, '246810');
  h.render()('Button', 'title', 'Verify and continue').onPress();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.verifications[0].challengeId, 'own-challenge');
  assert.equal(h.verifications[0].code, '246810');
  assert.equal(h.challenges.length, 0);
});

test('local preview is explicit and a queued challenge never claims delivery', () => {
  const local = screenHarness('verify', { challengeId: 'local', preview: '246810' });
  assert.match(local.render()('AuthScaffold').body, /No WhatsApp message was sent/);
  const delivered = screenHarness('verify', { challengeId: 'queued', maskedPhone: '•••• 1001' });
  assert.equal(delivered.render()('AuthScaffold').body, 'Enter the 6-digit code from WhatsApp for •••• 1001 to open your Neo account. Delivery may take a moment.');
  assert.equal(delivered.render()('OtpInput').value, '');
});
