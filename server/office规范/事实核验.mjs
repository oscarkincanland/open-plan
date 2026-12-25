/**
 * 事实核验（P0-4）：确定性中国 WGS84 硬阻断 + 6 维结构化事实溯源。
 *
 * 设计目标（方案 §2.4 + 复审条款 ⑥）：
 *   - 复用 server/map.mjs 导出的 CHINA_LNG_RANGE / CHINA_LAT_RANGE 常量（只读 import，不复制常量）；
 *   - 禁止默认 china：只有可信项目上下文明确取得「中国项目 + WGS84」时才按中国范围常量硬拦；
 *     缺省/未知/非中国/非 WGS84 → 不硬拦，采用值坐标记入 unverifiedItems（待核实）；
 *   - 按子句角色分类：unknown_crs / overseas_benchmark / critique_citation / adopted；
 *     纯纠错引用与海外对标分开记录不阻断，同句后半重新采用仍必须硬拦；
 *   - 6 维事实（metric/entity/year/scenario/direction/unit+value）最近邻绑定，防同句数值交换；
 *     严格同类量纲换算（万人↔人、万辆↔辆、%↔ratio），异族单位禁止换算；精度精确比对（仅 <1e-9 机器误差）；
 *   - 演示数据闸门 + strictFactCheck 严格模式，硬阻断独立于 qaPassed / 豁免 / 首稿例外。
 *
 * 本模块为服务端内部模块，不宣称产品对外入口。
 */
import { CHINA_LNG_RANGE, CHINA_LAT_RANGE } from "../map.mjs";

/** 可信上下文判定：仅「中国项目 + WGS84」两者都明确才可信；缺省/字段不全/trusted:false 视为未知。 */
export function isTrustedChinaWgs84Context(projectContext) {
  if (!projectContext || typeof projectContext !== "object") return false;
  if (projectContext.trusted === false) return false;
  const scopeRaw = String(projectContext.scope ?? projectContext.country ?? "").trim().toLowerCase();
  const crsRaw = String(projectContext.crs ?? "").trim().toUpperCase();
  const scopeChina = ["china", "cn", "中国", "zhongguo", "chinese"].includes(scopeRaw);
  const crsWgs84 = ["WGS84", "WGS-84", "EPSG:4326", "4326"].includes(crsRaw);
  return scopeChina && crsWgs84;
}

function lonOut(value, dir) {
  if (dir === "W") return { out: true, reason: "西经越界（中国为东经）" };
  const v = Number(value);
  if (!Number.isFinite(v)) return { out: false, reason: "" };
  if (v < CHINA_LNG_RANGE[0] || v > CHINA_LNG_RANGE[1]) return { out: true, reason: `经度 ${v} 超出 [${CHINA_LNG_RANGE[0]}, ${CHINA_LNG_RANGE[1]}]` };
  return { out: false, reason: "" };
}

function latOut(value, dir) {
  if (dir === "S") return { out: true, reason: "南纬越界（中国为北纬）" };
  const v = Number(value);
  if (!Number.isFinite(v)) return { out: false, reason: "" };
  if (v < CHINA_LAT_RANGE[0] || v > CHINA_LAT_RANGE[1]) return { out: true, reason: `纬度 ${v} 超出 [${CHINA_LAT_RANGE[0]}, ${CHINA_LAT_RANGE[1]}]` };
  return { out: false, reason: "" };
}

/** 抽取坐标提及（对、单经度、单纬度），过滤日期/温度/角度（不含方向字母或经纬标签的不提取）。 */
function extractCoordinateMentions(text) {
  const t = String(text ?? "");
  const mentions = [];
  const covered = [];
  const covers = (s, e) => covered.some(([a, b]) => s < b && e > a);
  const mark = (s, e) => covered.push([s, e]);
  const push = (m) => { mentions.push(m); mark(m.start, m.end); };

  // 1) ° 经纬度对（经度在前）：NUM°E/W , NUM°N/S
  const degPair = /([+-]?\d+(?:\.\d+)?)\s*°\s*([EWew])\s*[,，]\s*([+-]?\d+(?:\.\d+)?)\s*°\s*([NSns])/g;
  for (const m of t.matchAll(degPair)) {
    push({ kind: "pair", lon: parseFloat(m[1]), lonDir: m[2].toUpperCase(), lat: parseFloat(m[3]), latDir: m[4].toUpperCase(), text: m[0], start: m.index, end: m.index + m[0].length });
  }
  // 2) 中文经纬度对：东经/西经 NUM[度] [,] 北纬/南纬 NUM[度]
  const cnPair = /(东经|西经)\s*([+-]?\d+(?:\.\d+)?)\s*(?:度|°)?\s*[,，、]?\s*(北纬|南纬)\s*([+-]?\d+(?:\.\d+)?)\s*(?:度|°)?/g;
  for (const m of t.matchAll(cnPair)) {
    push({ kind: "pair", lon: parseFloat(m[2]), lonDir: m[1] === "东经" ? "E" : "W", lat: parseFloat(m[4]), latDir: m[3] === "北纬" ? "N" : "S", text: m[0], start: m.index, end: m.index + m[0].length });
  }
  // 3) 数字对：无论正负/带符号，都须所在子句命中明确坐标语境才判为经纬度（符号本身不是坐标依据；
  //    排除 km/h、车速、密度、指标、同比/增幅百分比等普通逗号/顿号小数对）
  const plainPair = /([+-]?\d+(?:\.\d+)?)\s*[,，]\s*([+-]?\d+(?:\.\d+)?)/g;
  for (const m of t.matchAll(plainPair)) {
    const a = m[1]; const b = m[2];
    if (covers(m.index, m.index + m[0].length)) continue;
    const ctxClause = clauseAround(t, m.index, m.index + m[0].length);
    if (!COORDINATE_CTX_RE.test(ctxClause.text)) continue; // 无坐标语境 → 普通数字对，不判坐标
    push({ kind: "pair", lon: parseFloat(a), lonDir: a.startsWith("-") ? "W" : "E", lat: parseFloat(b), latDir: b.startsWith("-") ? "S" : "N", text: m[0], start: m.index, end: m.index + m[0].length });
  }
  // 4) 单轴 ° 字母（E/W/N/S）
  const degAxis = /([+-]?\d+(?:\.\d+)?)\s*°\s*([EWNSewns])/g;
  for (const m of t.matchAll(degAxis)) {
    if (covers(m.index, m.index + m[0].length)) continue;
    const letter = m[2].toUpperCase();
    if (letter === "E" || letter === "W") push({ kind: "lon", lon: parseFloat(m[1]), lonDir: letter, text: m[0], start: m.index, end: m.index + m[0].length });
    else push({ kind: "lat", lat: parseFloat(m[1]), latDir: letter, text: m[0], start: m.index, end: m.index + m[0].length });
  }
  // 5) 中文单轴（经度/纬度/东经/西经/北纬/南纬 + 数值 + 可选 度/° + 可选方向字母）
  const cnAxis = /(东经|西经|北纬|南纬|经度|纬度)\s*([+-]?\d+(?:\.\d+)?)\s*(?:度|°)?\s*([EWNSewns])?/g;
  for (const m of t.matchAll(cnAxis)) {
    if (covers(m.index, m.index + m[0].length)) continue;
    const label = m[1]; const val = parseFloat(m[2]); const dirLetter = m[3] ? m[3].toUpperCase() : "";
    if (label === "东经" || label === "西经" || label === "经度") {
      const dir = label === "东经" ? "E" : label === "西经" ? "W" : (dirLetter === "E" || dirLetter === "W" ? dirLetter : "");
      push({ kind: "lon", lon: val, lonDir: dir, text: m[0], start: m.index, end: m.index + m[0].length });
    } else {
      const dir = label === "北纬" ? "N" : label === "南纬" ? "S" : (dirLetter === "N" || dirLetter === "S" ? dirLetter : "");
      push({ kind: "lat", lat: val, latDir: dir, text: m[0], start: m.index, end: m.index + m[0].length });
    }
  }
  return mentions;
}

/** 取坐标提及所在子句（按句末/分句标点切分），返回子句文本与起始偏移。 */
function clauseAround(text, start, end) {
  const t = String(text ?? "");
  let cs = start;
  while (cs > 0 && !/[。！？；，、：\n]/.test(t[cs - 1])) cs -= 1;
  let ce = end;
  while (ce < t.length && !/[。！？；，、：\n]/.test(t[ce])) ce += 1;
  return { text: t.slice(cs, ce), start: cs };
}

const OVERSEAS_RE = /东京|伦敦|纽约|新加坡|巴黎|首尔|柏林|悉尼|洛杉矶|海外|国外|境外|对标城市|国际对标|国际案例/;
const UNKNOWN_CRS_RE = /CGCS2000|西安\s*80|北京\s*54|高斯|克吕格|投影坐标|平面坐标|3度带|6度带|utm/i;
const CRITIQUE_RE = /超出|越界|超限|超上限|超下限|不符合|不正确|错误|应为|应改为|纠正|更正|不应|不允许|无效/;
const COORDINATE_CTX_RE = /坐标|经纬度|经度|纬度|东经|西经|北纬|南纬|WGS84|选址|中心点|控制点|度分秒/i;
const READOPT_RE = /应改为|修正为|更正为|纠正为|调整为|更新为|采用为|选用为|确定为|改为|改成|设为|选定|选用|采用/g;

/**
 * 逐坐标提及角色判定（按出现位置局部判定，支持同子句纠错后重新采用）：
 * - 海外对标 / 未知 CRS 优先；
 * - 重新采用动词（改为/应改为/修正为/采用/设为/选定…）之后的坐标是 adopted 采用值；
 * - 动词之前且带纠错标记（超出/越界/超限…）的是 critique_citation；
 * - 其余 adopted。
 */
function classifyMention(clause, mentionStart) {
  const s = String(clause.text || "");
  if (OVERSEAS_RE.test(s)) return "overseas_benchmark";
  if (UNKNOWN_CRS_RE.test(s)) return "unknown_crs";
  const relStart = mentionStart - clause.start;
  const verbIdx = [];
  for (const m of s.matchAll(READOPT_RE)) verbIdx.push(m.index);
  if (verbIdx.some((idx) => idx < relStart)) return "adopted"; // 重新采用动词之后 → 采用值
  if (CRITIQUE_RE.test(s)) return "critique_citation"; // 动词之前且带纠错标记 → 被纠错引用
  return "adopted";
}

/**
 * 中国 WGS84 边界硬阻断（确定性）。
 * @param {string} text 候选/正稿文本
 * @param {{ projectContext?: object }} opts
 * @returns {{ ok, issues, unverifiedItems, citedOutOfRange, overseasBenchmarks, unknownCrs, trustedContext, scope, crs }}
 */
export function checkChinaWgs84BoundsInText(text, { projectContext } = {}) {
  const trusted = isTrustedChinaWgs84Context(projectContext);
  const issues = [];
  const unverifiedItems = [];
  const citedOutOfRange = [];
  const overseasBenchmarks = [];
  const unknownCrs = [];

  for (const mention of extractCoordinateMentions(text)) {
    const clause = clauseAround(text, mention.start, mention.end);
    const role = classifyMention(clause, mention.start);
    let out = { out: false, reason: "" };
    if (mention.kind === "pair") {
      const l = lonOut(mention.lon, mention.lonDir);
      const a = latOut(mention.lat, mention.latDir);
      out = l.out ? l : (a.out ? a : { out: false, reason: "" });
    } else if (mention.kind === "lon") {
      out = lonOut(mention.lon, mention.lonDir);
    } else {
      out = latOut(mention.lat, mention.latDir);
    }

    if (role === "overseas_benchmark") {
      overseasBenchmarks.push({ text: mention.text, clause: clause.text });
      continue;
    }
    if (role === "unknown_crs") {
      unknownCrs.push({ text: mention.text, clause: clause.text });
      continue;
    }
    if (role === "critique_citation") {
      citedOutOfRange.push({ text: mention.text, clause: clause.text, outOfRange: out.out });
      continue;
    }
    // adopted
    if (!trusted) {
      unverifiedItems.push({ text: mention.text, clause: clause.text, reason: "上下文未知/非中国 WGS84，待核实" });
      continue;
    }
    if (out.out) {
      issues.push({ code: "geo_out_of_range", severity: "error", message: `采用值越界：${mention.text}（${out.reason}）`, context: clause.text });
    }
  }

  return {
    ok: !issues.some((i) => i.code === "geo_out_of_range"),
    issues,
    unverifiedItems,
    citedOutOfRange,
    overseasBenchmarks,
    unknownCrs,
    trustedContext: trusted,
    scope: trusted ? "china" : (projectContext?.scope ?? null),
    crs: projectContext?.crs ?? null,
  };
}

// ---------------------------------------------------------------------------
// 6 维结构化事实溯源
// ---------------------------------------------------------------------------

/** 量纲族换算：人口/数量族 万人↔人、万辆↔辆；比率族 %↔ratio。 */
function unitFamily(unit) {
  const u = String(unit ?? "").trim();
  if (u === "万人") return { family: "population", factor: 10000 };
  if (u === "人") return { family: "population", factor: 1 };
  if (u === "万辆") return { family: "vehicle", factor: 10000 };
  if (u === "辆") return { family: "vehicle", factor: 1 };
  if (u === "%") return { family: "ratio", factor: 0.01 };
  if (u === "ratio") return { family: "ratio", factor: 1 };
  return { family: u, factor: 1 };
}

/** 比对参考值（ref.value/unit）与候选值（cand.value/unit）。候选无单位时按参考单位族。 */
function compareFactValue(ref, cand) {
  const r = unitFamily(ref.unit);
  const c = cand.unit ? unitFamily(cand.unit) : r;
  if (r.family !== c.family) return { match: false, reason: "unit_mismatch" };
  const rb = Number(ref.value) * r.factor;
  const cb = Number(cand.value) * c.factor;
  if (!Number.isFinite(rb) || !Number.isFinite(cb)) return { match: false, reason: "value_invalid" };
  if (Math.abs(rb - cb) < 1e-9) return { match: true, reason: "" };
  return { match: false, reason: "value_mismatch" };
}

/** 文本切句（按句末标点 / 换行）。 */
function splitSentences(text) {
  return String(text ?? "").split(/[。！？\n]+/).map((s) => s.trim()).filter(Boolean);
}

/** 句子内切子句（按分句标点）。 */
function splitClauses(sentence) {
  return String(sentence ?? "").split(/[，；、：]+/).map((s) => s.trim()).filter(Boolean);
}

/** 子句内抽取 数值+单位 对（支持千分位；长单位优先；年份/日期归 year 维度，不作指标数值）。 */
function extractNumberUnitPairs(clause) {
  const src = String(clause ?? "");
  // 年份/日期区间（2025年 / 2025年度 / 2026-12-16 / 2026-2030 / 2026—2030）
  const yearRanges = [];
  const yrRe = /\d{4}\s*年(?:度)?|\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?|\d{4}[-—~]\d{4}/g;
  for (const m of src.matchAll(yrRe)) yearRanges.push([m.index, m.index + m[0].length]);
  const results = [];
  const re = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(万辆|万人|辆\/日|pcu\/h|km\/km²|km\/h|km²|辆|人|km|%|‰|ratio)?/g;
  for (const m of src.matchAll(re)) {
    const s = m.index, e = m.index + m[0].length;
    if (yearRanges.some(([a, b]) => s < b && e > a)) continue; // 年份/日期跳过
    const raw = m[1].replace(/,/g, "");
    results.push({ value: parseFloat(raw), raw: m[1], unit: m[2] || "", start: s, end: e });
  }
  return results;
}

const DEMO_SOURCE_RE = /演示数据|合成测试/;
const DEMO_LABEL_RE = /演示数据|演示素材|示例数据/;

/**
 * 6 维结构化事实溯源。
 * @param {string} text 正稿/候选文本
 * @param {{ referenceFacts?: Array|null, sourceMaterialText?: string, strictFactCheck?: boolean }} opts
 * @returns {{ ok, issues, unverifiedItems, demoLabelMissing }}
 */
export function verifyFactProvenance(text, { referenceFacts, sourceMaterialText = "", strictFactCheck = false } = {}) {
  const issues = [];
  const unverifiedItems = [];
  const refs = Array.isArray(referenceFacts) ? referenceFacts : [];

  // 演示数据闸门：素材含演示/合成标记而正稿未标注「演示数据」→ 硬阻断
  const sourceHasDemo = DEMO_SOURCE_RE.test(String(sourceMaterialText ?? ""));
  const textHasDemo = DEMO_LABEL_RE.test(String(text ?? ""));
  const demoLabelMissing = sourceHasDemo && !textHasDemo;
  if (demoLabelMissing) {
    issues.push({ code: "demo_label_missing", severity: "error", message: "素材为演示/合成数据，但正稿未标注「演示数据」，禁止正式发布" });
  }

  // 预切分：句子 → 子句 → 数值（支持千分位）
  const sentenceData = splitSentences(text).map((sentence) => ({
    sentence,
    clauses: splitClauses(sentence).map((clause) => ({ clause, numbers: extractNumberUnitPairs(clause) })),
  }));
  const claimed = new Set(); // `${si}:${ci}:${ni}`

  // 逐条参考事实：按 指标+对象+年份 定位句子，按 情景/时段/方向 最近邻绑定到子句数值（防同句交换）
  for (const ref of refs) {
    const metric = String(ref?.metric ?? "");
    const entity = String(ref?.entity ?? "");
    const year = String(ref?.year ?? "");
    const scenario = String(ref?.scenario ?? "");
    const direction = String(ref?.direction ?? "");
    let found = false;

    for (let si = 0; si < sentenceData.length; si += 1) {
      const sd = sentenceData[si];
      if (metric && !sd.sentence.includes(metric)) continue;
      if (entity && !sd.sentence.includes(entity)) continue;
      if (year && !sd.sentence.includes(year)) continue;

      let targetClauses = [];
      if (scenario || direction) {
        targetClauses = sd.clauses.filter((c) => (!scenario || c.clause.includes(scenario)) && (!direction || c.clause.includes(direction)));
        if (targetClauses.length === 0 && scenario) targetClauses = sd.clauses.filter((c) => c.clause.includes(scenario));
        if (targetClauses.length === 0 && direction) targetClauses = sd.clauses.filter((c) => c.clause.includes(direction));
      }
      if (targetClauses.length === 0) {
        const metricClause = metric ? sd.clauses.find((c) => c.clause.includes(metric)) : sd.clauses[0];
        if (metricClause) targetClauses = [metricClause];
      }

      for (const tc of targetClauses) {
        const ci = sd.clauses.indexOf(tc);
        for (let ni = 0; ni < tc.numbers.length; ni += 1) {
          claimed.add(`${si}:${ci}:${ni}`);
          found = true;
          const n = tc.numbers[ni];
          const cmp = compareFactValue(ref, n);
          if (!cmp.match) {
            const label = [metric, scenario, direction].filter(Boolean).join(" ");
            const candText = `${n.raw}${n.unit || ""}`;
            if (cmp.reason === "unit_mismatch") {
              issues.push({ code: "fact_mismatch", severity: strictFactCheck ? "error" : "warn", message: `事实量纲不符：${label} 应为 ${ref.value}${ref.unit}，文中为 ${candText}` });
            } else {
              issues.push({ code: "fact_mismatch", severity: strictFactCheck ? "error" : "warn", message: `事实数值不符：${label} 应为 ${ref.value}${ref.unit}，文中为 ${candText}` });
            }
          }
        }
      }
    }
    if (!found) {
      unverifiedItems.push({ type: "reference_not_found", metric, entity, year, scenario, direction, unit: ref?.unit, value: ref?.value });
    }
  }

  // 无源数字（未被任何参考事实引用的数值）→ 待核实
  for (let si = 0; si < sentenceData.length; si += 1) {
    for (let ci = 0; ci < sentenceData[si].clauses.length; ci += 1) {
      const tc = sentenceData[si].clauses[ci];
      for (let ni = 0; ni < tc.numbers.length; ni += 1) {
        if (!claimed.has(`${si}:${ci}:${ni}`)) {
          const n = tc.numbers[ni];
          unverifiedItems.push({ type: "unsourced_number", text: `${n.raw}${n.unit || ""}`, clause: tc.clause });
        }
      }
    }
  }

  const hardMismatch = issues.some((i) => i.code === "fact_mismatch" && i.severity === "error");
  return {
    ok: !demoLabelMissing && !hardMismatch,
    issues,
    unverifiedItems,
    demoLabelMissing,
  };
}

/**
 * 硬阻断判定（独立于 qaPassed / 豁免 / 首稿例外）：
 * geo_out_of_range、demo_label_missing、strictFactCheck 下的 fact_mismatch(error)、以及硬校验取文失败均显式阻断发布。
 */
export function decideHardBlock({ geoIssues = [], factIssues = [], strictFactCheck = false, checkUnavailable = false } = {}) {
  const codes = [];
  if (checkUnavailable) codes.push("hard_check_unavailable");
  for (const i of geoIssues) if (i?.code === "geo_out_of_range") codes.push("geo_out_of_range");
  for (const i of factIssues) {
    if (i?.code === "demo_label_missing") codes.push("demo_label_missing");
    if (i?.code === "fact_mismatch" && strictFactCheck === true && i?.severity === "error") codes.push("fact_mismatch");
  }
  return { blocked: codes.length > 0, codes: [...new Set(codes)] };
}
