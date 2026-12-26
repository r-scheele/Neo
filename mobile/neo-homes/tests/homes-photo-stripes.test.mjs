import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const h = (type, props, ...children) => typeof type === 'function' ? type({ ...props, children }) : { type, props: props ?? {}, children };
const ui = new Proxy({}, { get: (_, name) => name });
function load(path, imports = {}) {
  const exports = {};
  const source = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'h', esModuleInterop: true,
  } }).outputText;
  new Function('exports', 'require', 'h', source)(exports, name => imports[name] ?? ui, h);
  return exports;
}
const cn = { cn: (...names) => names.filter(Boolean).join(' ') };
let colour;
const stripes = load('../src/components/homes/photo-stripes.tsx', {
  nativewind: { styled: (component, mapping) => { colour = mapping; return component; } },
  'react-native': { StyleSheet: { absoluteFill: 'fill' } },
  'react-native-svg': { __esModule: true, default: 'Svg', Path: 'Path' },
});
const { PhotoSlot } = load('../src/components/homes/handoff.tsx', { './photo-stripes': stripes, '@/lib/cn': cn });
const { Photo } = load('../src/features/homes/listings-flow/components/bits.tsx', {
  '@/components/homes/photo-stripes': stripes, '@/lib/cn': cn, nativewind: { styled: component => component }, '../format': {},
});

function nodes(node) { return node && typeof node === 'object' ? [node, ...(node.children ?? []).flat(Infinity).flatMap(nodes)] : []; }
/** Every hairline as [left x, left y, right x, right y]. */
function lines(tree) {
  return nodes(tree).filter(node => node.type === 'Path').flatMap(node => [...node.props.d.matchAll(/M(\S+) (\S+)l(\S+) (\S+?)(?=M|$)/g)]
    .map(match => match.slice(1).map(Number)).map(([x, y, dx, dy]) => [x, y, x + dx, y + dy]));
}
/** The same hairlines as 900 pt wide, 1 pt high views turned -45 degrees about their middle. */
function turnedViews(count, step, left) {
  const reach = 450 * Math.SQRT1_2;
  return Array.from({ length: count }, (_, index) => {
    const x = left + 450, y = index * step + 0.5;
    return [x - reach, y + reach, x + reach, y - reach];
  });
}
function sameLines(actual, expected) {
  assert.equal(actual.length, expected.length);
  actual.forEach((line, index) => line.forEach((value, axis) => assert.ok(Math.abs(value - expected[index][axis]) < 0.05, `stripe ${index}: ${line} is not ${expected[index]}`)));
}

test('a photo placeholder keeps the hatching it had as turned views', () => {
  for (const [height, step] of [[48, 8], [64, 8], [119, 8], [120, 14], [150, 14], [248, 14]]) {
    sameLines(lines(PhotoSlot({ width: 48, height })), turnedViews(Math.ceil((height + 360) / step) + 8, step, -410));
  }
  sameLines(lines(Photo({ tag: null })), turnedViews(26, 14, -240));
});

test('the stripes take the theme border colour and let taps through', () => {
  const [svg, path] = nodes(Photo({ tag: null })).slice(1);
  assert.deepEqual(colour, { className: { target: false, nativeStyleMapping: { color: 'stroke' } } });
  assert.equal(path.props.className, 'text-border');
  assert.deepEqual([path.props.strokeWidth, path.props.fill], [1, 'none']);
  assert.deepEqual([svg.props.pointerEvents, svg.props.style], ['none', 'fill']);
});

test('a photo placeholder costs the same few views at every size', () => {
  for (const height of [48, 64, 150, 248, 900]) {
    const drawn = nodes(PhotoSlot({ width: 48, height })).map(node => node.type);
    assert.deepEqual(drawn, ['View', 'Svg', 'Path'], `${height} pt slot`);
  }
  assert.deepEqual(nodes(Photo({ tag: null })).map(node => node.type), ['View', 'Svg', 'Path']);
});
