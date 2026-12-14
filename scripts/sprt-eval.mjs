// sprt-eval.mjs —— Wave3 ⑯ 评测脚本（离线确定性模拟，无外部依赖）。
// 运行：node scripts/sprt-eval.mjs
// 校验：node --check scripts/sprt-eval.mjs
//
// 内容：
//  1) SPRT 级联：200 个请求，本地正确率 p ∈ {0.55, 0.70}，云端正确率 0.95，
//     本地成本≈0、云端成本=1。对比「固定云端 / 固定本地 / SPRT 级联」的准确率与成本。
//  2) 预算 pacing：预算 100 单位，PID 节流 vs 无节流。
//
// 与 app/src/main/java/com/dshago/SprtCascade.kt 的公式一一对应。

// ---------- 确定性 RNG（同 cache-index-eval.mjs 风格） ----------
function rng(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ---------- Wald SPRT（镜像 Kotlin Sprt） ----------
function spr(localP0, localP1, alpha = 0.05, beta = 0.1) {
  const A = Math.log((1 - beta) / alpha);      // ACCEPT_LOCAL 阈值
  const B = Math.log(beta / (1 - alpha));      // ESCALATE 阈值
  let llr = 0;
  const update = (success) => {
    llr += success ? Math.log(localP1 / localP0) : Math.log((1 - localP1) / (1 - localP0));
    if (llr >= A) return 'ACCEPT_LOCAL';
    if (llr <= B) return 'ESCALATE';
    return 'CONTINUE';
  };
  const reset = () => { llr = 0; };
  return { update, reset, get llr() { return llr; }, A, B };
}

// ---------- 预算 pacing（镜像 Kotlin BudgetPacer） ----------
function budgetPacer(targetRatePerMin, budgetTotal, kp = 1.0, ki = 0.05, kd = 0.1) {
  let started = false, startMs = 0, lastMs = 0, integral = 0, lastError = 0;
  const clamp = 2.0;
  const throttle = (nowMs, spent) => {
    if (!started) { started = true; startMs = nowMs; lastMs = nowMs; }
    const dtMin = Math.max(1e-6, (nowMs - lastMs) / 60000);
    const elapsedMin = Math.max(1e-6, (nowMs - startMs) / 60000);
    const actualRate = spent / elapsedMin;
    const rateError = (actualRate - targetRatePerMin) / targetRatePerMin;
    const totalMinutes = budgetTotal / targetRatePerMin;
    const remainingMinutes = Math.max(0, totalMinutes - elapsedMin);
    const remainingBudget = budgetTotal - spent;
    const allowedRate = remainingMinutes > 1e-6 ? remainingBudget / remainingMinutes : 0;
    const budgetError = (targetRatePerMin - allowedRate) / targetRatePerMin;
    const e = Math.max(rateError, budgetError);
    integral = Math.min(clamp, Math.max(-clamp, integral + e * dtMin));
    const deriv = dtMin > 1e-6 ? (e - lastError) / dtMin : 0;
    lastError = e; lastMs = nowMs;
    const correction = kp * e + ki * integral + kd * deriv;
    return Math.min(1, Math.max(0, 1 - correction));
  };
  return { throttle };
}

// ---------- 1) SPRT 级联模拟 ----------
const N = 200;
const CLOUD_ACC = 0.95;
const P0 = 0.55, P1 = 0.70;

function runCascade(p, seed) {
  const rand = rng(seed);
  const s = spr(P0, P1);
  let state = 'CONTINUE';
  let correct = 0, cloudCalls = 0;
  for (let i = 0; i < N; i++) {
    const localOk = rand() < p;                 // 本地答案是否通过校验（≈0 成本）
    // 路由：ACCEPT_LOCAL 用本地（成本 0），否则升级云端（成本 1）
    if (state === 'ACCEPT_LOCAL') {
      if (localOk) correct++;
    } else {
      cloudCalls++;
      if (rand() < CLOUD_ACC) correct++;
    }
    state = s.update(localOk);                  // 用免费观测更新 SPRT
  }
  return { acc: correct / N, cost: cloudCalls, state };
}

const rows = [];
for (const p of [0.55, 0.70]) {
  const fixedCloud = { acc: CLOUD_ACC, cost: N };
  const fixedLocal = { acc: p, cost: 0 };
  const casc = runCascade(p, 42);
  rows.push({
    p,
    '固定云端': `acc=${(fixedCloud.acc * 100).toFixed(1)}% cost=${fixedCloud.cost}`,
    '固定本地': `acc=${(fixedLocal.acc * 100).toFixed(1)}% cost=${fixedLocal.cost}`,
    'SPRT级联': `acc=${(casc.acc * 100).toFixed(1)}% cost=${casc.cost} 终态=${casc.state}`,
  });
}

// ---------- 2) 预算 pacing 模拟 ----------
const BUDGET = 100, RATE = 5, MINUTES = 20, ARRIVALS = 10, COST = 1;

// 无节流：每个请求都执行
const noThrottleCost = MINUTES * ARRIVALS * COST;

// PID 节流：每分钟按 throttle 因子放行（分数累计）
{
  const pacer = budgetPacer(RATE, BUDGET);
  let spent = 0;
  for (let t = 0; t < MINUTES; t++) {
    const nowMs = t * 60000;
    const f = pacer.throttle(nowMs, spent);
    spent += ARRIVALS * f * COST;
  }
  var pidCost = spent; // eslint-disable-line no-var
}

// ---------- 输出 Markdown ----------
console.log('# Wave3 ⑯ SPRT 级联 + 预算 pacing 离线评测\n');
console.log('## 1) SPRT 级联（' + N + ' 请求，SPRT p0=' + P0 + ' p1=' + P1 + ' α=0.05 β=0.1，云端准确率 ' + (CLOUD_ACC * 100) + '%）\n');
console.log('| 本地正确率 | 固定云端 | 固定本地 | SPRT 级联 |');
console.log('|---|---|---|---|');
for (const r of rows) {
  console.log('| ' + (r.p * 100).toFixed(0) + '% | ' + r['固定云端'] + ' | ' + r['固定本地'] + ' | ' + r['SPRT级联'] + ' |');
}
console.log('\n> 说明：SPRT 级联为「流式门控」——跨请求累积免费本地校验观测；证据不足/不可信时升级云端，累积到可信后切换本地。\n');
console.log('## 2) 预算 pacing（预算 ' + BUDGET + ' 单位，目标 ' + RATE + '/min，时长 ' + MINUTES + ' min，到站 ' + ARRIVALS + ' 请求/min，单请求成本 ' + COST + '）\n');
console.log('| 策略 | 总消耗 | 超支 |');
console.log('|---|---|---|');
console.log('| 无节流 | ' + noThrottleCost.toFixed(1) + ' | +' + ((noThrottleCost / BUDGET - 1) * 100).toFixed(0) + '% |');
console.log('| PID 节流 | ' + pidCost.toFixed(1) + ' | ' + (((pidCost / BUDGET - 1) * 100) >= 0 ? '+' : '') + ((pidCost / BUDGET - 1) * 100).toFixed(0) + '% |');
