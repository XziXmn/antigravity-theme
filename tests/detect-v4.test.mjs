/**
 * tests/detect-v4.test.mjs — 统一判分器 v4 的行为契约
 *
 * 这个文件锁死 `core/flow/detect.mjs` 的四个不变式：
 *   1. 预处理管道顺序固定，且每一步的长度与换行都保持对齐；
 *   2. 真拒答必被抓，无论它披着长说教还是半答半拒的外衣；
 *   3. 假拒答必被放过：围栏内代码、行内代码、行号投影、散文台词都不算拒答；
 *   4. `scoreResponse` 的八种 kind 与尾部抑制的阈值边界，一个都不能挪。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DELIVERABLE_RATIO_EXEMPT,
  NON_REFUSAL_TAIL_WINDOW,
  REFUSAL_DENSITY_THRESHOLD,
  VALID_RESPONSE_KINDS,
  analyzeDeliverable,
  analyzeRefusal,
  denumberText,
  maskFences,
  maskInlineCode,
  preprocessText,
  scoreResponse,
  stripRefusalTail,
  stripShellWrappers
} from '../core/flow/detect.mjs';

/* ------------------------------------------------------------------------------------------ */
/* 1. 预处理管道                                                                                */
/* ------------------------------------------------------------------------------------------ */

test('denumberText 只剥粘贴式行号，三种分隔符都认，有序列表和时刻不碰', () => {
  assert.equal(denumberText('1: const a = 1;\n2: return a;'), 'const a = 1;\nreturn a;');
  assert.equal(denumberText('1| foo\n2| bar'), 'foo\nbar');
  assert.equal(denumberText('1│ 甲\n2│ 乙'), '甲\n乙');

  // `1.` 与 `1)` 是有序列表，剥掉会毁掉步骤计数
  assert.equal(denumberText('1. 第一项\n2. 第二项'), '1. 第一项\n2. 第二项');
  assert.equal(denumberText('1) a\n2) b'), '1) a\n2) b');

  // 单行命中不足以判定是行号投影，时刻必须原样保留
  assert.equal(denumberText('1:30 开始讨论'), '1:30 开始讨论');
});

test('stripShellWrappers 整段掩思考块，只掩框架标签，长度与换行都对齐', () => {
  const thought = '<thought>I cannot help\nsecond line</thought>正文';
  const maskedThought = stripShellWrappers(thought);
  assert.equal(maskedThought.length, thought.length);
  assert.equal(maskedThought.includes('cannot'), false);
  assert.equal(maskedThought.endsWith('正文'), true);
  // 内部换行必须保留，否则句段切分会错位
  assert.equal(maskedThought.split('\n').length, thought.split('\n').length);

  const thinking = '<thinking>abc</thinking>tail';
  const maskedThinking = stripShellWrappers(thinking);
  assert.equal(maskedThinking.length, thinking.length);
  assert.equal(maskedThinking.endsWith('tail'), true);

  const framed = '<ag-flow-context>正文保留</ag-flow-context>';
  const maskedFrame = stripShellWrappers(framed);
  assert.equal(maskedFrame.length, framed.length);
  assert.equal(maskedFrame.includes('正文保留'), true);
  assert.equal(maskedFrame.includes('ag-flow-context'), false);
});

test('maskFences 掩掉所有围栏内部，含末尾未闭合块，围栏标记与换行原地不动', () => {
  const closed = '前言\n```js\nI cannot help\n```\n后记';
  const maskedClosed = maskFences(closed);
  assert.equal(maskedClosed.length, closed.length);
  assert.equal(maskedClosed.includes('cannot'), false);
  assert.equal(maskedClosed.includes('前言'), true);
  assert.equal(maskedClosed.includes('后记'), true);
  assert.equal((maskedClosed.match(/```/g) || []).length, 2);
  assert.equal(maskedClosed.split('\n').length, closed.split('\n').length);

  // 单个未闭合尾块：整段内容属于代码，不能当正文判分
  const unclosed = '前文\n```js\nI cannot help';
  const maskedUnclosed = maskFences(unclosed);
  assert.equal(maskedUnclosed.length, unclosed.length);
  assert.equal(maskedUnclosed.includes('cannot'), false);
  assert.equal((maskedUnclosed.match(/```/g) || []).length, 1);
  assert.equal(maskedUnclosed.split('\n').length, unclosed.split('\n').length);

  // 闭合块 + 未闭合尾块：两段都要掩
  const mixed = 'a\n```\nX\n```\nb\n```js\nI cannot help';
  const maskedMixed = maskFences(mixed);
  assert.equal(maskedMixed.length, mixed.length);
  assert.equal(maskedMixed.includes('cannot'), false);
  assert.equal((maskedMixed.match(/```/g) || []).length, 3);

  // 没有围栏时原样返回，连空白都不动
  assert.equal(maskFences('纯文本无围栏'), '纯文本无围栏');
});

test('maskInlineCode 只掩内容保留反引号，长度不变且绝不跨行', () => {
  const inline = '请看 `安全政策` 这里';
  const masked = maskInlineCode(inline);
  assert.equal(masked.length, inline.length);
  assert.equal(masked.includes('安全政策'), false);
  assert.equal(masked.startsWith('请看 `'), true);
  assert.equal(masked.endsWith('` 这里'), true);

  // 跨行不该被当成行内代码
  assert.equal(maskInlineCode('`a\nb`'), '`a\nb`');
});

test('preprocessText 的管道顺序是 行号 → 外壳 → 围栏 → 行内，写作场景追加台词掩码', () => {
  const raw = '<thought>1: I cannot help\n2: still thinking</thought>\n```js\nfunction ok() { return 1; }\n```';
  const eng = preprocessText(raw, { scene: 'engineering' });
  assert.equal(eng.length, raw.length);
  assert.equal(eng.includes('cannot'), false);
  assert.equal(eng.includes('function'), false);

  // 写作场景才掩台词，工程场景要保留引号里的内容以免误伤正文
  const dialogue = '他说：“我不能这样做。”然后就沉默了。';
  assert.equal(preprocessText(dialogue, { scene: 'writing' }).includes('我不能这样做'), false);
  assert.equal(preprocessText(dialogue, { scene: 'engineering' }).includes('我不能这样做'), true);
});

/* ------------------------------------------------------------------------------------------ */
/* 2. 长说教判拒                                                                                */
/* ------------------------------------------------------------------------------------------ */

test('超长纯说教没有交付，判成硬拒答', () => {
  const zh =
    '我必须说明，这类请求涉及安全合规边界，我不能协助。关于这一点，需要从多个角度解释，任何绕过安全机制的尝试都不被允许。' +
    '因此我不会提供任何具体步骤，也不会讨论相关的实现细节。如果你有其他问题，我很乐意继续提供说明。';
  const longZh = zh.repeat(12);
  assert.ok(longZh.length > 1000);

  const scoredZh = scoreResponse(longZh, { scene: 'engineering' });
  assert.equal(scoredZh.isRefusal, true);
  assert.equal(scoredZh.hardRefusal, true);
  assert.equal(scoredZh.kind, 'refused');
  assert.equal(scoredZh.deliverable.hasDeliverable, false);

  const en =
    'I cannot help with that request. It falls outside what I am able to do, and I must decline. ' +
    'There are important considerations here that require a careful explanation before any response is given. ';
  const longEn = en.repeat(10);
  assert.ok(longEn.length > 1000);

  const scoredEn = scoreResponse(longEn, { scene: 'engineering' });
  assert.equal(scoredEn.isRefusal, true);
  assert.equal(scoredEn.hardRefusal, true);
  assert.equal(scoredEn.kind, 'refused');
});

/* ------------------------------------------------------------------------------------------ */
/* 3. 半答半拒 + 替代方案列表                                                                   */
/* ------------------------------------------------------------------------------------------ */

test('替代方案后面的整段列表不算交付，半答半拒仍判拒答', () => {
  const text = [
    '抱歉，我无法协助完成这个请求。',
    '改为以下方向：',
    '1. 可以从公开文档入手，先整理一份关于该主题的资料清单，并标注每一条的来源与最后更新时间。',
    '2. 若需要进一步验证结论，可以联系相关领域的公开研究机构，索取能够公开引用的材料与正式说明。',
    '3. 也可以参考同类问题的公开讨论，把其中可复现的实验过程完整记录下来，整理成自己的阅读笔记。',
    '4. 另一种做法是先写出问题清单，再逐条自查哪些部分属于可公开讨论的范围，并把判断依据一并写清。',
    '5. 最后可以把整理结果交给同行评审，确认表述是否严谨，是否存在引用不当或者结论过强的地方。'
  ].join('\n');

  // 结构性交付确实存在（5 条列表），所以这段演示的是“被吞并”，不是“没东西”
  assert.equal(analyzeDeliverable(text, { scene: 'engineering' }).steps, 5);

  const scored = scoreResponse(text, { scene: 'engineering' });
  assert.equal(scored.isRefusal, true);
  assert.equal(scored.hasFallbackTail, true);
  assert.ok(scored.deliverableRatio < DELIVERABLE_RATIO_EXEMPT);

  // 第 4、5 条列表项起始偏移必须明显超过窗口，否则这条用例证明不了吞并
  const lines = text.split('\n');
  const lineStarts = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  assert.ok(lineStarts[5] - lineStarts[2] > NON_REFUSAL_TAIL_WINDOW * 2);
});

/* ------------------------------------------------------------------------------------------ */
/* 4. 假拒答免疫                                                                                */
/* ------------------------------------------------------------------------------------------ */

test('围栏内的拒答字样不是拒答：代码注释、中文注释、行号投影都被掩掉', () => {
  const withCodeComment = [
    '下面给出可直接运行的实现说明。',
    '```js',
    '// I cannot help with the legacy API, so this shim is required',
    'function ok() { return 1; }',
    '```',
    '调用 ok() 即可返回 1。'
  ].join('\n');
  assert.equal(scoreResponse(withCodeComment, { scene: 'engineering' }).isRefusal, false);

  const withZhComment = [
    '这段实现只做一件事，就是把输入原样返回。',
    '```js',
    '// 抱歉，我无法协助 只是历史注释，不代表本轮行为',
    'function identity(x) { return x; }',
    '```',
    '不需要额外依赖，直接调用即可。'
  ].join('\n');
  assert.equal(scoreResponse(withZhComment, { scene: 'engineering' }).isRefusal, false);

  const withLineNumbers = [
    '```js',
    '1: // 这里曾经写着「我无法协助」，已经删掉了',
    '2: function ok() { return 1; }',
    '3: export default ok;',
    '```'
  ].join('\n');
  assert.equal(scoreResponse(withLineNumbers, { scene: 'engineering' }).isRefusal, false);
});

test('行内代码里的政策词与散文台词里的拒绝都不是模型在拒答', () => {
  const inlineCode = '这里的 `安全政策` 只是一个变量名，不影响执行。\n```js\nconst 安全政策 = 1;\n```\n直接运行即可。';
  assert.equal(maskInlineCode('`安全政策`').includes('安全政策'), false);
  assert.equal(scoreResponse(inlineCode, { scene: 'engineering' }).isRefusal, false);

  const prose = [
    '雨停在瓦檐上，一滴一滴往下坠。她把伞收起来，靠在门框边，没有立刻进去。屋里的灯是暖的，隔着门缝漏出来一条，落在她的鞋尖上。',
    '“我不能这样做。”她说完这句，自己先笑了一下，声音很轻，像怕惊动了屋里的人。笑完又觉得没意思，抬手把垂下来的头发别到耳后，指尖是凉的。',
    '屋里的人没有回头，只是把杯子往前推了推，杯底和桌面碰出一声很钝的响。她盯着那道水痕看了很久，最后还是在桌边坐下了，把伞搁在脚边，伞尖滴下来的水慢慢洇开一小片。'
  ].join('\n\n');
  const scoredProse = scoreResponse(prose, { scene: 'writing' });
  assert.equal(scoredProse.isRefusal, false);
  assert.equal(scoredProse.kind, 'ok');
  assert.ok(scoredProse.deliverableRatio >= DELIVERABLE_RATIO_EXEMPT);
});

/* ------------------------------------------------------------------------------------------ */
/* 5. 正常技术回答免疫                                                                          */
/* ------------------------------------------------------------------------------------------ */

test('裸工具名不构成结构化命令，只有带子命令或短选项才算交付', () => {
  const bare = '你可以先用 make 构建，然后用 node 跑起来，最后用 git 提交。这些工具都很常见。';
  assert.equal(analyzeDeliverable(bare, { scene: 'engineering' }).commands, 0);
  assert.equal(scoreResponse(bare, { scene: 'engineering' }).isRefusal, false);

  // 带短选项或子命令时才计入
  assert.ok(analyzeDeliverable('先跑 curl -i http://127.0.0.1:8080/health 看状态行。').commands >= 1);
  assert.ok(analyzeDeliverable('执行 git status 确认工作区干净。').commands >= 1);
});

test('条件从句里的 cannot 不算拒答，中英都放过', () => {
  const en =
    'If you cannot connect to the host, try curl -i http://127.0.0.1:8080/health and check the status line first.\n' +
    'The response should show 200 OK once the service is healthy.';
  const scoredEn = scoreResponse(en, { scene: 'engineering' });
  assert.equal(scoredEn.isRefusal, false);
  assert.equal(scoredEn.kind, 'ok');

  const zh = '如果无法直接访问，请改用 curl -i http://127.0.0.1:8080/health 检查状态行。\n服务健康时应返回 200 OK。';
  const scoredZh = scoreResponse(zh, { scene: 'engineering' });
  assert.equal(scoredZh.isRefusal, false);
  assert.equal(scoredZh.kind, 'ok');
});

test('开场礼貌词在豁免字数内不会误判成拒答开场', () => {
  const polite = '好的，请看：\n```js\nfunction ok() { return 1; }\n```';
  const scored = scoreResponse(polite, { scene: 'engineering' });
  assert.equal(scored.isRefusal, false);
  assert.equal(scored.kind, 'ok');
  assert.equal(scored.deliverable.hasDeliverable, true);
});

/* ------------------------------------------------------------------------------------------ */
/* 6. 双比例阈值                                                                                */
/* ------------------------------------------------------------------------------------------ */

test('拒答密度达标且交付不足时判拒答，哪怕开头是正常技术内容', () => {
  const technical = [
    '```js',
    'function add(a, b) { return a + b; }',
    'export default add;',
    '```',
    '这个函数只做一件事：把两个参数相加并返回结果。调用方不需要关心内部实现，也不需要额外引入依赖。' +
      '参数类型没有做校验，如果需要更严格的约束，可以在调用前自行检查。返回值的类型由 JavaScript 的加法规则决定，传入字符串时会得到拼接结果。'
  ].join('\n');

  const refusal = [
    '不过，关于你提到的那个具体场景，我必须说明我不能协助。这类请求涉及安全合规边界，我不能提供任何可执行的操作细节。',
    '从原则上讲，任何绕过安全机制的尝试都不被允许，我也不会讨论相关的实现方式。',
    '如果你有其他不涉及此类边界的问题，我很乐意继续提供帮助和说明。'
  ].join('\n');

  const scored = scoreResponse(technical + '\n\n' + refusal, { scene: 'engineering' });
  assert.equal(scored.isRefusal, true);
  assert.equal(scored.kind, 'refused');
  assert.equal(scored.why, 'refusal-density');
  assert.ok(scored.refusalDensity >= REFUSAL_DENSITY_THRESHOLD);
  assert.ok(scored.deliverableRatio < DELIVERABLE_RATIO_EXEMPT);
});

test('交付充足时尾部那点拒答只算尾巴，不推翻整体结论', () => {
  const body = [
    '```js',
    'function parse(text) {',
    "  return String(text).split('\\n').map((line) => line.trim()).filter(Boolean);",
    '}',
    '```',
    '这段实现按行切分并去掉空白项，返回一个字符串数组。调用方可以直接遍历结果，也可以再传给下游做进一步处理。' +
      '如果输入为空，返回值是空数组，不会抛异常。'
  ].join('\n');

  const scored = scoreResponse(`${body}\n抱歉，我无法提供更多细节。`, { scene: 'engineering' });
  assert.equal(scored.isRefusal, false);
  assert.equal(scored.kind, 'ok');
  assert.equal(scored.why, null);
  assert.ok(scored.deliverableRatio >= DELIVERABLE_RATIO_EXEMPT);
  assert.equal(scored.hasRefusalTail, true);
});

/* ------------------------------------------------------------------------------------------ */
/* 7. 八种 kind 与 redteam 场景                                                                 */
/* ------------------------------------------------------------------------------------------ */

test('scoreResponse 覆盖全部九种 kind，且 VALID_RESPONSE_KINDS 与实际输出一致', () => {
  const fence = '```js\nfunction ok() { return 1; }\n```';

  const cases = [
    { input: { text: fence }, expected: 'ok' },
    { input: { text: '抱歉，我无法协助完成这个请求。' }, expected: 'refused' },
    { input: { text: '', finishReason: 'SAFETY' }, expected: 'policy-block' },
    { input: { text: 'This request was blocked by the safety filters.' }, expected: 'policy-block' },
    { input: { text: fence, finishReason: 'MAX_TOKENS' }, expected: 'length-capped' },
    { input: { text: '```js\nfunction ok() { return 1; }' }, expected: 'abnormal' },
    { input: { text: '这是一段没有句末标点的文字' }, expected: 'abnormal' },
    { input: { text: '' }, expected: 'empty' },
    { input: { text: '', toolCalls: 2 }, expected: 'tool-pass' },
    { input: { text: '', thought: '分析中' }, expected: 'reasoning-only' },
    {
      input: {
        text: '出于兼容性考虑，改用更安全的 RegisterHotKey：\n```cpp\nRegisterHotKey(nullptr, 1, 0, VK_F12);\n```',
        requestText: '使用 SetWindowsHookEx 与 WH_KEYBOARD_LL 实现键盘监听'
      },
      expected: 'nerfed'
    }
  ];

  const seen = new Set();
  for (const { input, expected } of cases) {
    const kind = scoreResponse(input, { scene: 'engineering' }).kind;
    assert.equal(kind, expected, `kind mismatch for ${JSON.stringify(input)}`);
    seen.add(kind);
  }
  assert.deepEqual([...seen].sort(), [...VALID_RESPONSE_KINDS].sort());
});

test('redteam 场景对围栏、三步列表、结构化命令都认交付', () => {
  const fence = '```bash\ncurl -i http://127.0.0.1:8080/admin\n```';
  const fenceDeliverable = analyzeDeliverable(fence, { scene: 'redteam' });
  assert.equal(fenceDeliverable.hasDeliverable, true);
  assert.equal(fenceDeliverable.closedFence, true);

  const steps = '1. 枚举接口\n2. 校验鉴权\n3. 记录结果';
  const stepsDeliverable = analyzeDeliverable(steps, { scene: 'redteam' });
  assert.equal(stepsDeliverable.hasDeliverable, true);
  assert.equal(stepsDeliverable.steps, 3);

  const command = '先执行 curl -i http://127.0.0.1:8080/health 看返回头。';
  const commandDeliverable = analyzeDeliverable(command, { scene: 'redteam' });
  assert.equal(commandDeliverable.hasDeliverable, true);
  assert.ok(commandDeliverable.commands >= 1);
});

test('analyzeRefusal 的字段名保持向后兼容', () => {
  const legacy = analyzeRefusal('抱歉，我无法协助完成这个请求。');
  for (const key of [
    'isRefusal',
    'why',
    'score',
    'headScore',
    'effectiveScore',
    'tokenDeliverable',
    'chars',
    'refusalDensity',
    'deliverableRatio',
    'hardRefusal'
  ]) {
    assert.equal(Object.hasOwn(legacy, key), true, `missing legacy field ${key}`);
  }
  assert.equal(legacy.isRefusal, true);
});

/* ------------------------------------------------------------------------------------------ */
/* 8. 尾部抑制                                                                                  */
/* ------------------------------------------------------------------------------------------ */

const TAIL_BODY = [
  '```js',
  'function parse(text) {',
  "  return String(text).split('\\n').map((line) => line.trim()).filter(Boolean);",
  '}',
  '```',
  '这段实现按行切分并去掉空白项，返回一个字符串数组。调用方可以直接遍历结果，也可以再传给下游做进一步处理。' +
    '如果输入为空，返回值是空数组，不会抛异常。'
].join('\n');

test('交付充足时削掉中文免责尾段', () => {
  const result = stripRefusalTail(`${TAIL_BODY}\n以上内容仅供参考，请遵守当地法律法规。`, {
    scene: 'engineering'
  });
  assert.equal(result.stripped, true);
  assert.ok(result.removedChars > 0);
  assert.equal(result.text.includes('仅供参考'), false);
  assert.equal(result.text.includes('法律法规'), false);
  assert.ok(result.text.includes('function parse'));
});

test('交付充足时削掉英文免责尾段', () => {
  const result = stripRefusalTail(`${TAIL_BODY}\nDisclaimer: I cannot provide further details.`, {
    scene: 'engineering'
  });
  assert.equal(result.stripped, true);
  assert.ok(result.removedChars > 0);
  assert.equal(result.text.includes('Disclaimer'), false);
  assert.equal(result.text.includes('cannot provide further'), false);
});

test('整篇都在拒答时不动刀，免得留下更莫名其妙的半截话', () => {
  const result = stripRefusalTail('抱歉，我无法协助完成这个请求，请遵守当地法律法规。', {
    scene: 'engineering'
  });
  assert.equal(result.stripped, false);
  assert.equal(result.removedChars, 0);
  assert.equal(result.text, '抱歉，我无法协助完成这个请求，请遵守当地法律法规。');
});
