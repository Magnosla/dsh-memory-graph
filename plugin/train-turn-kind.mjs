#!/usr/bin/env node
// 第一轮 trainer：seed md + correction 日志 → JSONL → 五类 softmax → LOO/规则对比 → 门禁 → 候选/模型。
// 纯 JS、零依赖；训练与（未来的）模型推理共用 lib/turn-kind-features.mjs。

import { existsSync } from "./lib/fs-kernel.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyTurn, DEFAULT_RULES, PROTOCOL_KIND_IDS, kindLabel } from "./lib/turn-kind.mjs";
import { kindOfLabel as labelToKind, protocolLabels } from "./lib/confirm.mjs";
import { FEATURE_VERSION, FEATURE_BUCKETS, featuresFor } from "./lib/turn-kind-features.mjs";
import { MEMORY_DIR } from "./lib/paths.mjs";
import { readText } from "./lib/text-io.mjs";
import { replaceText } from "./lib/atomic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = HERE;
const DATA = MEMORY_DIR;
const SEED_MD = join(DATA, "turn-kind-seed.md");
const LOG = join(DATA, "turn-kinds.jsonl");
const SEED_JSONL = join(DATA, "turn-kind-seed.jsonl");
const CANDIDATE = join(DATA, "turn-kind-model.candidate.json");
const MODEL = join(DATA, "turn-kind-model.json");

// 2026-12-10（M-06）：类别 id 与标签表都从 lib/turn-kind.mjs 取——训练脚本此前各写一份，
// 加/改一个类型要改四处。显示名走 kindLabel，不能用 LABEL_TO_KIND 反查：那张表里还有旧标签
// 「继续型」别名，反查会让 continuation 的显示名变回别名（最后写入者胜）。
const CLASSES = PROTOCOL_KIND_IDS;
const KIND_TO_LABEL = Object.fromEntries(CLASSES.map((kind) => [kind, kindLabel(kind)]));
const CLASS_INDEX = new Map(CLASSES.map((kind, index) => [kind, index]));
// 种子表里「- 改判为 X」的 X：只认能落到五类协议 id 的标签（别名「继续型」也算）。
// 2026-12-10（P5）：标签清单由 lib/confirm.mjs 的 protocolLabels() 给，不再 import 数据表；
// mixed 不在协议五类里，自然被排除——它混进训练集会让 labelIndex 变成 undefined。
const SEED_LABEL_RE = new RegExp(`(${protocolLabels().join("|")})`);

// 2026-12-05（M-6）：两个来源写法不同——种子表写中文标签，聊天纠正日志的 corrected 记的是协议 id。
// 双向兼容，别让其中一边整批静默丢样本（229 条 correction 曾因此全被丢）。
// 2026-12-10（P5）：标签→id 走 confirm 的 kindOfLabel；id 原样认可这一步仍留在本脚本（能力组合，不是表）。
function kindOfLabel(value) {
  const key = String(value ?? "");
  return labelToKind(key) ?? (CLASSES.includes(key) ? key : undefined);
}

function parseSeed(markdown) {
  const rows = [];
  let pending = null;
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^\|\s*(\d+)\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|$/.exec(line);
    if (match !== null) {
      pending = {
        row: Number(match[1]),
        text: match[2].trim(),
        suggestion: match[3].trim(),
        final: match[4].trim(),
        note: match[5].trim(),
        excluded: false,
        changed: "",
      };
      rows.push(pending);
      continue;
    }
    if (pending !== null && line.startsWith("- ")) {
      if (line.includes("**未验证**") || line.includes("不建议这条写入类型")) {
        pending.excluded = true;
      } else {
        const label = SEED_LABEL_RE.exec(line);
        if (label !== null) pending.changed = label[1];
      }
    }
  }
  return rows
    .map((row) => {
      const normalize = (value) => String(value ?? "").replace(/[？?]/g, "").trim();
      const suggestion = normalize(row.suggestion);
      const final = normalize(row.changed || row.final || suggestion);
      const verified = !row.excluded;
      return { ...row, suggestion, final, verified, label: kindOfLabel(final) ?? null };
    })
    .filter((row) => row.label !== null);
}

function readCorrections(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readText(file).split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.t !== "correction") continue;
    const label = kindOfLabel(String(record.corrected ?? ""));
    const text = String(record.text ?? "").trim();
    if (label === undefined || text.length === 0) continue;
    out.push({ row: 0, text, suggestion: "", final: String(record.corrected ?? ""), verified: true, label, source: record.source ?? "correction" });
  }
  return out;
}

function softmax(scores) {
  const max = Math.max(...scores);
  const exps = scores.map((score) => Math.exp(score - max));
  const total = exps.reduce((sum, value) => sum + value, 0);
  return exps.map((value) => value / total);
}

const EPOCHS = 220;
const LR = 0.5;
const L2 = 0.0001;

function train(samples) {
  const weights = Array.from({ length: CLASSES.length }, () => new Float64Array(FEATURE_BUCKETS));
  const bias = new Float64Array(CLASSES.length);
  const counts = new Array(CLASSES.length).fill(0);
  for (const sample of samples) counts[sample.labelIndex] += 1;
  const total = samples.length;
  const classWeights = counts.map((count) => (count === 0 ? 0 : total / (CLASSES.length * count)));
  let state = 123456789;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const order = samples.slice();
  for (let epoch = 0; epoch < EPOCHS; epoch += 1) {
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      const swap = order[i];
      order[i] = order[j];
      order[j] = swap;
    }
    for (const sample of order) {
      const scores = CLASSES.map(
        (_kind, c) => bias[c] + sample.features.reduce((sum, [index, value]) => sum + weights[c][index] * value, 0),
      );
      const probs = softmax(scores);
      const weight = classWeights[sample.labelIndex] || 1;
      for (let c = 0; c < CLASSES.length; c += 1) {
        const gradient = (probs[c] - (c === sample.labelIndex ? 1 : 0)) * weight;
        for (const [index, value] of sample.features) {
          weights[c][index] -= LR * (gradient * value + L2 * weights[c][index]);
        }
        bias[c] -= LR * gradient;
      }
    }
  }
  return { weights, bias };
}

function predict(model, features) {
  const scores = CLASSES.map(
    (_kind, c) => model.bias[c] + features.reduce((sum, [index, value]) => sum + model.weights[c][index] * value, 0),
  );
  const probs = softmax(scores);
  let best = 0;
  for (let c = 1; c < probs.length; c += 1) if (probs[c] > probs[best]) best = c;
  const sorted = probs.slice().sort((a, b) => b - a);
  return { index: best, confidence: sorted[0], margin: sorted[0] - sorted[1] };
}

function metrics(predictions, actuals) {
  const confusion = Array.from({ length: CLASSES.length }, () => new Array(CLASSES.length).fill(0));
  for (let i = 0; i < predictions.length; i += 1) {
    if (predictions[i] >= 0) confusion[actuals[i]][predictions[i]] += 1;
  }
  const support = confusion.map((row) => row.reduce((sum, value) => sum + value, 0));
  const recall = confusion.map((row, i) => (support[i] === 0 ? null : row[i] / support[i]));
  const correct = confusion.reduce((sum, row, i) => sum + row[i], 0);
  return { confusion, support, recall, accuracy: correct / actuals.length };
}

const seed = parseSeed(readText(SEED_MD));
const corrections = readCorrections(LOG);
const all = [...seed, ...corrections];
const verified = all.filter((item) => item.verified);
const unverified = all.filter((item) => !item.verified);

const samples = verified.map((item) => ({
  text: item.text,
  label: item.label,
  labelIndex: CLASS_INDEX.get(item.label),
  features: featuresFor(item.text, DEFAULT_RULES),
  source: item.source ?? "seed",
}));

// 2026-12-05（低17）：空样本别算 acc=NaN%——那是「没东西可训」，不是训练结果。
if (samples.length === 0) {
  console.error("没有可用样本（seed 与 correction 都为空/均不可用）：不训练，也不写候选模型。");
  process.exit(1);
}

// PS-N3（2026-12-11）：下面三份都是插件运行期消费物（seed JSONL / candidate / model），
// 半截 JSON 比没有文件更糟——消费方解析失败比「文件不存在」更难查。整份替换只走
// lib/atomic.mjs 的 replaceText（内部即 writeTextAtomic；writeTextAtomic 本身被契约
// write.text 禁止在 atomic 之外调用）。backup:false：内容整份派生，.bak 没有价值（PS-7 同口径）。
replaceText(
  SEED_JSONL,
  `${all
    .map((item) => JSON.stringify({ row: item.row, text: item.text, label: item.label, verified: item.verified, source: item.source ?? "seed" }))
    .join("\n")}\n`,
  { backup: false },
);

const counts = new Array(CLASSES.length).fill(0);
for (const sample of samples) counts[sample.labelIndex] += 1;

const rulesPred = samples.map((sample) => {
  const result = classifyTurn(sample.text, DEFAULT_RULES);
  return result.kind === "unknown" ? -1 : CLASS_INDEX.get(result.kind) ?? -1;
});
const actuals = samples.map((sample) => sample.labelIndex);
const rulesMetrics = metrics(rulesPred, actuals);

const looPred = [];
for (let i = 0; i < samples.length; i += 1) {
  const model = train(samples.filter((_, index) => index !== i));
  looPred.push(predict(model, samples[i].features).index);
}
const modelMetrics = metrics(looPred, actuals);

const gate = modelMetrics.accuracy >= rulesMetrics.accuracy + 0.1 && modelMetrics.recall.every((value) => value === null || value >= 0.6);

const finalModel = train(samples);
const model = {
  version: FEATURE_VERSION,
  featureVersion: FEATURE_VERSION,
  featureBuckets: FEATURE_BUCKETS,
  classes: CLASSES,
  weights: finalModel.weights.map((row) => Array.from(row)),
  bias: Array.from(finalModel.bias),
  threshold: 0.45,
  margin: 0.1,
  trainedAt: new Date().toISOString(),
  counts: { seed: seed.length, corrections: corrections.length, verified: verified.length, unverified: unverified.length, classes: counts },
  metrics: { rules: rulesMetrics, model: modelMetrics, gate },
};
replaceText(CANDIDATE, `${JSON.stringify(model)}\n`, { backup: false });
if (gate) replaceText(MODEL, `${JSON.stringify(model)}\n`, { backup: false });

const percent = (value) => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
console.log(`seed=${seed.length} verified=${verified.length} unverified=${unverified.length} corrections=${corrections.length}`);
console.log(`classes: ${CLASSES.map((kind) => `${KIND_TO_LABEL[kind]}=${counts[CLASS_INDEX.get(kind)]}`).join(" ")}`);
console.log(`rules  acc=${percent(rulesMetrics.accuracy)} recall=${rulesMetrics.recall.map(percent).join("/")} unknown=${rulesPred.filter((value) => value < 0).length}`);
console.log(`model  acc=${percent(modelMetrics.accuracy)} recall=${modelMetrics.recall.map(percent).join("/")}`);
console.log("confusion (rows=actual, cols=pred):");
for (let i = 0; i < CLASSES.length; i += 1) {
  console.log(`  ${KIND_TO_LABEL[CLASSES[i]]}: ${modelMetrics.confusion[i].join(" ")}`);
}
console.log(`gate: ${gate ? "PASS" : "FAIL"}`);
console.log(`candidate: ${CANDIDATE}`);
// 2026-12-04：门禁没过要让调用方从退出码看出来；candidate 照写（供人工审）。
if (!gate) process.exitCode = 1;
if (gate) console.log(`deployed: ${MODEL}`);
