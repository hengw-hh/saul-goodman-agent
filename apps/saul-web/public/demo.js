// Quick intake cards + Demo Mode scripted replies.
// Demo replies are clearly labelled as demo output; they never claim a real tool ran.

export const QUICK_CASES = [
  {
    id: 'deposit',
    icon: '🏠',
    title: '房东克扣押金怎么反杀',
    tag: 'TENANT v. LANDLORD',
    prompt: '我退租时房东以“墙面磨损”为由扣了我全部押金 6000 元，但入住时就有这些痕迹。我该怎么一步步把押金要回来？',
  },
  {
    id: 'contract',
    icon: '📄',
    title: '霸王合同条款排雷拆解',
    tag: 'CONTRACT REVIEW',
    prompt: '健身房让我签一份合同：“会员费一经缴纳概不退还；本店有权单方调整营业时间与服务内容；最终解释权归本店所有。”帮我拆解这些条款里的雷。',
  },
  {
    id: 'desert',
    icon: '🏜️',
    title: '聊聊沙漠扛七百万保释金',
    tag: 'EPISODE RECALL · RAG',
    prompt: 'Saul，跟我讲讲你和 Mike 在沙漠里扛着七百万保释金徒步回来的那次经历——那趟差事到底教会了你什么？',
  },
  {
    id: 'remember',
    icon: '🗂️',
    title: '记住我的谈判邮件偏好',
    tag: 'MEMORY · saul_remember',
    prompt: '请记住我的偏好：以后帮我写谈判邮件时，语气要礼貌但强硬，开头先列出我方事实依据，结尾一定给对方明确的回复截止日期。',
  },
];

const DEMO_REPLIES = {
  deposit: `**English:**
Listen, pal—your landlord thinks your security deposit is his personal retirement fund? It's all good, man. Let's take this step by step. First, pack your evidence file: move-in and move-out photos, your exact lease clause on normal wear and tear, and every text message where he admitted the place was already worn. Second, send a calm, written demand letter citing the lease clause and giving him a firm seven-day deadline to return the full six thousand. Keep it polite, keep it sharp—juries love the reasonable person in the room. If he still stalls, escalate through local housing mediation or small claims.

**中文：**
听着，朋友——房东想把你的押金当成他的养老金？**S'all good, man.** 我们一步步来：
1. **先把证据装进卷宗**：入住与退房照片、租赁合同里关于“正常损耗”的原文条款、以及聊天记录。
2. **先礼后兵发书面催款函**：援引合同条款和交接记录，给对方明确 **7 日内** 退还 6000 元的截止期限，保留送达记录。
3. **到期升级**：走当地住房调解、消费者投诉或小额诉讼渠道。

*演示模式回复：一般性思路参考，不构成正式法律意见，具体程序请核对当地法规或咨询持证律师。*`,

  contract: `**English:**
I've read more contracts than you've had hot meals at Los Pollos Hermanos, and this one is a textbook "heads I win, tails you lose" trap. First, a blanket no-refund clause usually won't protect a business if they breach first, shut down, or slash the service. Second, unilateral right to change hours and services with zero limits is a blank check—push back for advance written notice and a pro-rata refund if they make material changes. Third, "final interpretation belongs to the store" is pure theater; when standard-form terms are ambiguous, the law typically reads them against the drafter. Before you sign anything, tell them straight: fix these clauses, put every verbal promise in an addendum, and hand over a signed original.

**中文：**
我看过的合同比你吃过的 Los Pollos Hermanos 还多，这份是典型的“我赢你输”格式条款：
1. **“概不退还”**：商家自身违约、缩水或跑路时，一刀切不退费往往站不住脚。
2. **“单方调整营业时间与服务”**：无边界变更权等于空白支票，要求写明提前通知期限与重大变更可按比例退费。
3. **“最终解释权归本店”**：装饰性条款，格式条款有歧义时通常作不利于提供方的解释。

签字前明确要求修改条款、把口头承诺写进附件，并拿走合同原件。*演示模式回复：一般性分析，不构成正式法律意见。*`,

  desert: `**English:**
Ah, that errand... honestly, I still think about those shoes every time I take a long walk. All I had to do was pick up two bags—seven million bucks in cash for Lalo's bail. Simple, right? Next thing you know, it's gunmen, scorching desert sun, a yellow Suzuki full of bullet holes, and Mike wearing that permanent "I told you so" face. That trip taught me three things: money is never just money, you can sweet-talk a jury but you can't negotiate with the desert, and when Mike Ehrmantraut tells you we're walking back, you better hope you wore the right shoes.

**中文：**
啊……那趟差事，我到现在走路还会想起那双鞋。原本只是去拎两个装满七百万现金的包给拉洛交保释金，结果变成枪手伏击、酷热沙漠、打成筛子的黄色铃木，还有麦克那张写着“我早就说过”的脸。那趟教会我三件事：钱从来不只是钱；三寸不烂之舌能说服陪审团，但说服不了沙漠；当麦克说“我们走路回去”时，你最好穿对了鞋。

*演示模式回复：基于剧集情节的角色扮演；真实网关模式下会通过 saul_recall 检索剧集库。*`,

  remember: `**English:**
Got it, boss. In live mode I'd file that straight into your client preferences: polite yet firm tone, lead with a clean timeline and numbered facts, and always close with a hard deadline for their written reply. A great negotiation email works just like a great billboard—clear in three seconds, impossible to ignore, and makes the other side just nervous enough to respond.

**中文：**
收到，老板。真实连接网关后我会通过 \`saul_remember\` 记入你的客户偏好：语气礼貌但强硬、开头先摆事实与时间线、结尾给出明确书面回复截止日期。好的谈判邮件就像好的广告牌——一眼看懂、过目不忘，还让对方有点坐不住。

*⚠️ 演示模式：并未真正调用 \`saul_remember\` 或写入 MEMORY.md。*`,
};

const GENERIC_REPLIES = [
  `**English:**
Hey there—door's unlocked, grab a seat. Got trouble knocking? Better Call Saul! Take a breath and give me the facts in order: what happened, what proof you're holding in your hand, and the exact outcome you want. Around this office, the client is always right—right up until the paper trail says otherwise.

**中文：**
门没锁，进来坐。惹上麻烦了？**Better Call Saul!** 先深呼吸，按顺序告诉我三件事：发生了什么、手里有什么证据、你真正想要的结果。在这家律所，客户永远是对的——直到证据说不是。

*演示模式回复：未连接真实网关，可在设置中关闭演示模式。*`,
  `**English:**
I hear you, pal. Sounds messy, sure, but messy is not dead-on-arrival—trust me, I built a law firm in the back of a nail salon. First, don't fire off an angry reply; second, move every conversation into writing; third, screenshot and timestamp everything. Bring the file next round—it's all good, man.

**中文：**
我听到了，朋友。听起来麻烦，但绝不是死局——信我，我在美甲店后屋都把律所干起来了。先别冲动回怼，把沟通全转成书面，截图留档标好日期。**S'all good, man.**

*演示模式回复：一般性建议，不构成正式法律意见。*`,
];

/** Pick a scripted demo reply for a prompt. */
export function demoReplyFor(prompt) {
  const hit = QUICK_CASES.find((c) => c.prompt === prompt);
  if (hit) return DEMO_REPLIES[hit.id];
  const t = String(prompt);
  if (/押金|房东|租/u.test(t)) return DEMO_REPLIES.deposit;
  if (/合同|条款|签/u.test(t)) return DEMO_REPLIES.contract;
  if (/沙漠|保释|Mike|七百万/u.test(t)) return DEMO_REPLIES.desert;
  if (/记住|偏好|remember/iu.test(t)) return DEMO_REPLIES.remember;
  return GENERIC_REPLIES[t.length % GENERIC_REPLIES.length];
}

/**
 * Stream a demo reply in small chunks, mimicking SSE deltas.
 * @param {string} text
 * @param {(delta: string) => void} onDelta
 * @param {AbortSignal} signal
 */
export async function streamDemo(text, onDelta, signal) {
  await sleep(450, signal); // "Saul is reading your file…"
  let i = 0;
  while (i < text.length) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const step = 2 + Math.floor(Math.random() * 5);
    onDelta(text.slice(i, i + step));
    i += step;
    const ch = text[i - 1];
    await sleep(/[。！？\n]/u.test(ch) ? 70 : 16, signal);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}
