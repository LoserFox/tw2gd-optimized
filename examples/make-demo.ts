import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
// A small, reproducible SB3. The custom block runs atomically inside a yielding repeat.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import Zip from '@turbowarp/jszip';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function block(opcode, parent, next = null, inputs = {}, fields = {}, mutation = undefined) {
  return {
    opcode,
    parent,
    next,
    inputs,
    fields,
    mutation,
    shadow: false,
    topLevel: !parent,
    ...(!parent && { x: 32, y: opcode === 'procedures_definition' ? 260 : 30 }),
  };
}
const num = (value) => [1, [4, String(value)]];
const points = { VARIABLE: ['score', 'score-id'] };
const signature = {
  tagName: 'mutation',
  children: [],
  proccode: 'advance %s',
  argumentids: '["arg"]',
  warp: 'true',
};
const blocks = {
  start: block('event_whenflagclicked', null, 'init'),
  init: block('data_setvariableto', 'start', 'loop', { VALUE: num(0) }, points),
  loop: block('control_repeat', 'init', 'check', { TIMES: num(20), SUBSTACK: [2, 'call'] }),
  call: block('procedures_call', 'loop', null, { arg: num(12) }, {}, signature),
  check: block('control_if', 'loop', null, { CONDITION: [2, 'gt'], SUBSTACK: [2, 'up'] }),
  gt: block('operator_gt', 'check', null, {
    OPERAND1: [3, [12, 'score', 'score-id'], [10, '']],
    OPERAND2: num(19),
  }),
  up: block('motion_changeyby', 'check', null, { DY: num(40) }),
  definition: block('procedures_definition', null, 'move', { custom_block: [1, 'proto'] }),
  proto: {
    ...block(
      'procedures_prototype',
      'definition',
      null,
      { arg: [1, 'param'] },
      {},
      { ...signature, argumentnames: '["distance"]', argumentdefaults: '[""]' },
    ),
    shadow: true,
  },
  param: {
    ...block('argument_reporter_string_number', 'proto', null, {}, { VALUE: ['distance', null] }),
    shadow: true,
  },
  move: block('motion_changexby', 'definition', 'inc', { DX: [3, 'amount', [4, '1']] }),
  amount: block('argument_reporter_string_number', 'move', null, {}, { VALUE: ['distance', null] }),
  inc: block('data_changevariableby', 'move', null, { VALUE: num(1) }, points),
};
async function demo() {
  const zip = new Zip();
  const targets = [true, false].map((isStage, layerOrder) => {
    const svg = isStage
      ? '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"><rect width="480" height="360" fill="#112338"/><path stroke="#397185" stroke-dasharray="4 5" fill="none" d="M120 180H360V140"/></svg>'
      : '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><path fill="#62efcf" d="M0 0L32 16L0 32L7 16Z"/></svg>';
    const assetId = createHash('md5').update(svg).digest('hex');
    const md5ext = assetId + '.svg';
    zip.file(md5ext, svg);
    return {
      isStage,
      name: isStage ? 'Stage' : 'Arrow',
      layerOrder,
      variables: isStage ? { 'score-id': ['score', 0] } : {},
      lists: {},
      broadcasts: {},
      comments: {},
      blocks: isStage ? {} : blocks,
      currentCostume: 0,
      costumes: [
        {
          name: 'default',
          assetId,
          md5ext,
          dataFormat: 'svg',
          bitmapResolution: 1,
          rotationCenterX: isStage ? 240 : 16,
          rotationCenterY: isStage ? 180 : 16,
        },
      ],
      sounds: [],
      volume: 100,
      ...(isStage
        ? { tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null }
        : {
            visible: true,
            x: -120,
            y: 0,
            size: 100,
            direction: 90,
            draggable: false,
            rotationStyle: 'all around',
          }),
    };
  });
  zip.file(
    'project.json',
    JSON.stringify({
      targets,
      monitors: [],
      extensions: [],
      meta: { semver: '3.0.0', vm: '0.2.0', agent: 'tw2gd' },
    }),
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
export default demo;
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) demo().then((buffer) => fs.writeFileSync(__dirname + '/demo.sb3', buffer));
