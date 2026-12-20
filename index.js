/**
 * 自动生图台 · SillyTavern 扩展
 * 聊天时自动（或手动）把剧情画成一张图：
 *   聊天正文 -> 电脑上的生图台（/api/write 写姿势 tag）-> 黑短发熟女 gloss 工作流（LoRA v2 第 8 轮）-> 贴回聊天
 *
 * 依赖电脑端：ComfyUI(8188) + 生图台(8190) + lan_proxy(8189)，模型 blkstyle_v2_ep008.safetensors
 */

import { extension_settings } from '../../../extensions.js';
import { getContext } from '../../../st-context.js';
import { eventSource, event_types } from '../../../events.js';

const MODULE = 'auto_image_studio';
const LOG = '[自动生图台]';
const DEFAULT_BASE = 'http://192.168.1.4:8189';

const DEFAULT_SETTINGS = {
    base: DEFAULT_BASE,
    auto: true,
    every: 1,
    cooldown: 45,
    minLen: 60,
    size: 'portrait',
    extra: '',
    lastTags: '',
};

/* ------------------------------------------------------------------ *
 * 工作流模板：与生图台 gloss 档一致（Illustrious-XL + blkstyle_v2_ep008 + 1.35x 二遍）
 * ------------------------------------------------------------------ */

const WF_TEMPLATE = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-XL-v1.0.safetensors' } },
    2: {
        class_type: 'CLIPTextEncode',
        inputs: {
            text: 'warmgloss, 1girl, mature female, solo, short black hair, bob cut, blunt bangs, red eyes, ' +
                'detailed face, detailed eyes, black off-shoulder dress, long sleeves, high slit, indoor, ' +
                'library, bookshelf, window, warm sunlight, backlighting, film grain, painterly, %prompt%',
            clip: ['12', 1],
        },
    },
    3: {
        class_type: 'CLIPTextEncode',
        inputs: {
            text: 'out of frame, cropped, face cut off, head out of frame, worst quality, low quality, lowres, ' +
                'bad anatomy, bad hands, extra digits, extra limbs, missing fingers, fused fingers, mutated, ' +
                'deformed, watermark, signature, text, jpeg artifacts, blurry, multiple views, plastic, 3d render, ' +
                'smile, smiling, grin, smirk, laughing, happy expression, teeth, child, loli, teen, young, petite, ' +
                'cel shading, flat color, vivid colors, 3d render, plastic, deformed face, bad face, ' +
                'asymmetrical eyes, cross-eyed, ugly, extra people, duplicate character',
            clip: ['12', 1],
        },
    },
    4: { class_type: 'EmptyLatentImage', inputs: { width: '%width%', height: '%height%', batch_size: 1 } },
    5: {
        class_type: 'KSampler',
        inputs: {
            seed: '%seed%', steps: 30, cfg: 5.5, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise: 1.0,
            model: ['12', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0],
        },
    },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    7: { class_type: 'ImageScaleBy', inputs: { upscale_method: 'lanczos', scale_by: 1.35, image: ['6', 0] } },
    8: { class_type: 'VAEEncode', inputs: { pixels: ['7', 0], vae: ['1', 2] } },
    9: {
        class_type: 'KSampler',
        inputs: {
            seed: '%seed%', steps: 18, cfg: 5.5, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise: 0.3,
            model: ['12', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['8', 0],
        },
    },
    10: { class_type: 'VAEDecode', inputs: { samples: ['9', 0], vae: ['1', 2] } },
    11: { class_type: 'SaveImage', inputs: { filename_prefix: 'bbi_gloss', images: ['10', 0] } },
    12: {
        class_type: 'LoraLoader',
        inputs: {
            lora_name: 'blkstyle_v2_ep008.safetensors', strength_model: 0.9, strength_clip: 0.9,
            model: ['1', 0], clip: ['1', 1],
        },
    },
};

/* ------------------------------------------------------------------ *
 * 提示词规范（只写姿势/景别/视线/表情，固定人物场景由工作流负责）
 * ------------------------------------------------------------------ */

const SPEC_FOR_SERVER = [
    '【本次任务】上面是一段聊天剧情。从里面挑一个最适合画成一张图的瞬间（优先最后一段），写成一张图的提示词。',
    '【固定配方，禁止重复写】人物固定为黑短发齐刘海熟女、红瞳、黑色露肩长袖高开叉裙；场景固定为暖光书房；画风固定。这些已由工作流写好，你一个字都不要写。',
    '【只写这些】核心动作 -> 辅助姿态 -> 景别 -> 视线 -> 冷脸表情 -> 手部道具/局部。合计 6~16 个英文小写 danbooru 短 tag，逗号分隔，多词用空格。',
    '【绝对不能写】人数词(1girl/solo/2girls/mature female/woman等)；任何发型发色瞳色词；任何服装词；任何场景光线画风质量词(library/bookshelf/window/sunlight/warm/painterly/masterpiece等)；任何笑容类词(smile/smiling/grin/smirk/laughing/happy/blush/open mouth)。',
    '【景别】只写一个：close-up / upper body / medium shot / cowboy shot / full body / wide shot，且要容得下动作（坐姿、涉及腿、跪姿至少 medium shot 或 full body）。',
    '【视线】只写一个：looking at viewer / looking away / looking down / looking up / looking back / closed eyes。',
    '【表情】只写一个冷脸词：expressionless / serious / frown / pout / half-closed eyes。',
    '【输出】prompt 填这些 tag，negative 留空字符串，note 一句话中文。',
].join('\n');

const SPEC_FOR_ST = [
    '你是 danbooru tag 编写员。把下面的聊天剧情挑一个最适合画的瞬间，写成一张图的姿势提示词。',
    '固定配方（黑短发齐刘海熟女、红瞳、黑裙、暖光书房、画风）已经由工作流写好，禁止输出：人数词、发型发色瞳色、服装、场景、光线、画风、质量词、任何笑容词。',
    '只写：核心动作 -> 辅助姿态 -> 一个景别(close-up/upper body/medium shot/cowboy shot/full body/wide shot) -> 一个视线(looking at viewer/looking away/looking down/looking at viewer等) -> 一个冷脸表情(expressionless/serious/frown/pout/half-closed eyes) -> 手部道具。',
    '6~16 个英文小写 tag，逗号分隔。只输出这一行 tag，不要解释、不要引号、不要换行。',
].join('\n');

// 保护固定配方：过滤掉模型可能多写的冲突词
const FORBIDDEN = [
    /\b(1girl|1boy|2girls|2boys|3girls|multiple girls|multiple boys|solo|mature female|woman|women|female|male|girl|boy|loli|child)\b/i,
    /\bhair\b|bangs|\bbob cut\b|ponytail|twintails?|braids?|ahoge/i,
    /\b(black|red|blue|green|brown|blonde|white|silver|grey|gray|pink|purple|orange|golden|amber) (hair|eyes)\b/i,
    /\bdress(es|ed)?\b|off[- ]shoulder|long sleeves?|high slit|uniform|skirt|shirt|clothes|clothing|outfit/i,
    /\b(library|bookshelf|bookshelves|bookcase|indoor|window|sunlight|backlighting|backlight|film grain|warm light|warm lighting|warm sunlight|sunbeam|sunbeams)\b/i,
    /\b(smile|smiling|grin|smirk|laughing|happy|blush|blushing|open mouth|teeth|seductive|cheerful)\b/i,
    /\b(masterpiece|best quality|high quality|very aesthetic|absurdres|highres|detailed|4k|8k|cinematic|bokeh|depth of field|soft shading|semi-realistic|warmgloss|painterly)\b/i,
];

/* ------------------------------------------------------------------ *
 * 设置
 * ------------------------------------------------------------------ */

function settings() {
    if (!extension_settings[MODULE]) {
        extension_settings[MODULE] = structuredClone(DEFAULT_SETTINGS);
    }
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (extension_settings[MODULE][k] === undefined) {
            extension_settings[MODULE][k] = v;
        }
    }
    return extension_settings[MODULE];
}

function persist() {
    getContext().saveSettingsDebounced();
}

function baseUrl() {
    return String(settings().base || DEFAULT_BASE).trim().replace(/\/+$/, '');
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

function notify(msg, type = 'info') {
    try {
        if (window.toastr && typeof window.toastr[type] === 'function') {
            window.toastr[type](msg, '自动生图台');
            return;
        }
    } catch { /* ignore */ }
    console.log(LOG, msg);
}

let pillTimer = null;
function showPill(text) {
    let el = document.getElementById('ais-pill');
    if (!el) {
        el = document.createElement('div');
        el.id = 'ais-pill';
        document.body.appendChild(el);
    }
    el.textContent = text;
    el.style.display = 'block';
}

function hidePill() {
    const el = document.getElementById('ais-pill');
    if (el) el.style.display = 'none';
    if (pillTimer) {
        clearInterval(pillTimer);
        pillTimer = null;
    }
}

function cleanText(s) {
    return String(s || '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanTagToken(t) {
    let s = String(t || '').trim();
    s = s.replace(/^[-*•\d.\s]+/, '');
    s = s.replace(/^\(([^:()]+):[\d.]+\)$/, '$1');
    s = s.replace(/^["'`]+|["'`]+$/g, '');
    return s.trim();
}

function filterTags(raw) {
    const seen = new Set();
    const out = [];
    for (const piece of String(raw || '').split(/[,\n，]+/)) {
        const t = cleanTagToken(piece);
        if (!t) continue;
        if (FORBIDDEN.some(re => re.test(t))) continue;
        const key = t.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(t);
        if (out.length >= 18) break;
    }
    return out;
}

/* ------------------------------------------------------------------ *
 * 生成提示词 tag
 * ------------------------------------------------------------------ */

function buildSourceText(ctx, index) {
    const chat = ctx.chat || [];
    const msg = chat[index];
    const parts = [];
    const prev = chat[index - 1];
    if (prev && prev.is_user && typeof prev.mes === 'string') {
        const u = cleanText(prev.mes);
        if (u) parts.push('用户：' + u.slice(-350));
    }
    parts.push('剧情正文：' + cleanText(msg.mes).slice(-1300));
    return parts.join('\n\n');
}

async function tagsFromServer(text) {
    const body = {
        text,
        mode: 'anime',
        extra: SPEC_FOR_SERVER + (settings().extra ? '\n【额外要求】\n' + settings().extra : ''),
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90000);
    let res;
    try {
        res = await fetch(baseUrl() + '/api/write', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: ctrl.signal,
        });
    } catch (e) {
        throw new Error('连不上生图台（' + baseUrl() + '）：' + (e?.message || e));
    } finally {
        clearTimeout(timer);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) {
        throw new Error(data?.error || ('生图台返回 HTTP ' + res.status));
    }
    if (data.source === 'local') {
        throw new Error('生图台没配大模型 API key，写不出贴合剧情的 tag');
    }
    const tags = filterTags(data.prompt || '');
    if (!tags.length) throw new Error('生图台返回的提示词过滤后为空');
    return tags;
}

async function tagsFromST(text) {
    const ctx = getContext();
    if (typeof ctx.generateRaw !== 'function') throw new Error('当前酒馆版本不支持 generateRaw');
    const raw = await ctx.generateRaw({
        systemPrompt: SPEC_FOR_ST,
        prompt: text,
        responseLength: 180,
        quietToLoud: false,
    });
    let line = String(raw || '').replace(/<think(?:ing)?\b[\s\S]*?<\/think(?:ing)?>/gi, '').trim();
    line = line.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '').trim();
    line = line.split('\n').map(s => s.trim()).filter(Boolean)[0] || '';
    line = line.replace(/^(prompt|tags?)\s*[:：]\s*/i, '').replace(/^["']|["']$/g, '');
    const tags = filterTags(line);
    if (!tags.length) throw new Error('酒馆模型没写出可用的 tag');
    return tags;
}

async function buildTags(text) {
    try {
        return await tagsFromServer(text);
    } catch (e) {
        console.warn(LOG, '生图台写提示词失败，改试酒馆当前模型', e);
        const firstErr = e;
        try {
            return await tagsFromST(text);
        } catch (e2) {
            throw new Error(firstErr?.message || e2?.message || String(e2));
        }
    }
}

/* ------------------------------------------------------------------ *
 * ComfyUI（经生图台 /comfy 代理）
 * ------------------------------------------------------------------ */

function buildWorkflow(tags, w, h, seed) {
    const wf = structuredClone(WF_TEMPLATE);
    wf['2'].inputs.text = wf['2'].inputs.text.replace('%prompt%', tags);
    wf['4'].inputs.width = w;
    wf['4'].inputs.height = h;
    wf['5'].inputs.seed = seed;
    wf['9'].inputs.seed = seed;
    return wf;
}

async function submitWorkflow(wf) {
    const res = await fetch(baseUrl() + '/comfy/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: wf, client_id: 'auto-image-studio' }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.prompt_id) {
        let err = data?.error;
        if (err && typeof err === 'object') err = err.message || JSON.stringify(err);
        throw new Error(err || ('ComfyUI 拒绝了任务（HTTP ' + res.status + '）'));
    }
    return data.prompt_id;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitResult(pid, onTick) {
    const t0 = Date.now();
    const TIMEOUT = 8 * 60 * 1000;
    while (Date.now() - t0 < TIMEOUT) {
        await sleep(1500);
        let hist;
        try {
            const r = await fetch(baseUrl() + '/comfy/history/' + encodeURIComponent(pid));
            hist = await r.json();
        } catch {
            continue;
        }
        if (!hist || !hist[pid]) {
            if (onTick) onTick(Math.floor((Date.now() - t0) / 1000));
            continue;
        }
        const entry = hist[pid];
        const status = entry.status || {};
        const errs = (status.messages || []).filter(m => m && m[0] === 'execution_error');
        if (errs.length) {
            const d = errs[0][1] || {};
            throw new Error('ComfyUI 执行报错：' + (d.exception_message || d.node_type || '未知节点'));
        }
        const images = Object.values(entry.outputs || {}).flatMap(o => o.images || []);
        if (images.length) return images[0];
        throw new Error('任务结束但没有产出图片');
    }
    throw new Error('等了 8 分钟还没出图，任务可能卡住了');
}

function viewUrl(img) {
    const q = new URLSearchParams({
        filename: img.filename,
        subfolder: img.subfolder || '',
        type: img.type || 'output',
    });
    return baseUrl() + '/comfy/view?' + q.toString();
}

async function fetchBase64(url) {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('取图失败 HTTP ' + resp.status);
    const blob = await resp.blob();
    return await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result).split(',')[1]);
        fr.onerror = () => reject(new Error('图片转码失败'));
        fr.readAsDataURL(blob);
    });
}

async function saveToST(base64, filename) {
    const ctx = getContext();
    const resp = await fetch('/api/images/upload', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ image: base64, format: 'png', filename }),
    });
    if (!resp.ok) throw new Error('保存图片到酒馆失败 HTTP ' + resp.status);
    const data = await resp.json();
    return data.path;
}

async function appendImageMessage(ctx, path, meta) {
    const mes = {
        name: '自动生图台',
        is_user: false,
        is_system: true,
        send_date: Date.now(),
        mes: `![](${path})`,
        extra: { auto_image_studio: meta },
    };
    ctx.chat.push(mes);
    ctx.addOneMessage(mes, { scroll: true });
    await ctx.saveChat();
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

let busy = false;
let lastRunAt = 0;
let aiCount = 0;

async function generateForMessage(index, opts = {}) {
    const ctx = getContext();
    const msg = ctx.chat?.[index];
    if (!msg || msg.is_user || typeof msg.mes !== 'string' || !msg.mes.trim()) {
        if (!opts.auto) notify('这条消息不能画', 'warning');
        return;
    }
    if (busy) {
        if (!opts.auto) notify('正在出图，等这张画完', 'warning');
        return;
    }
    busy = true;
    lastRunAt = Date.now();
    const t0 = Date.now();
    try {
        setStatus('写提示词…');
        showPill('自动生图台：写提示词…');
        const text = buildSourceText(ctx, index);
        const tags = await buildTags(text);
        settings().lastTags = tags.join(', ');
        persist();

        const [w, h] = settings().size === 'landscape' ? [1216, 832] : [832, 1216];
        const seed = Math.floor(Math.random() * 2 ** 31);
        const wf = buildWorkflow(tags.join(', '), w, h, seed);

        setStatus('提交任务…');
        showPill('自动生图台：提交任务…');
        const pid = await submitWorkflow(wf);

        setStatus('生成中…');
        if (pillTimer) clearInterval(pillTimer);
        pillTimer = setInterval(() => {
            showPill(`自动生图台：生成中 ${Math.floor((Date.now() - t0) / 1000)}s`);
        }, 1000);
        const img = await waitResult(pid);
        if (pillTimer) {
            clearInterval(pillTimer);
            pillTimer = null;
        }

        showPill('自动生图台：保存图片…');
        const b64 = await fetchBase64(viewUrl(img));
        const path = await saveToST(b64, `autoimg-${Date.now()}`);
        const ms = Date.now() - t0;
        await appendImageMessage(ctx, path, { tags, seed, ms, size: settings().size });

        setStatus(`完成 ${Math.round(ms / 1000)} 秒：${tags.join(', ')}`, 'ok');
        if (!opts.auto) notify(`画好了（${Math.round(ms / 1000)} 秒）`, 'success');
    } catch (e) {
        console.error(LOG, e);
        const msgText = e?.message || String(e);
        setStatus(msgText, 'err');
        notify(msgText, 'error');
    } finally {
        busy = false;
        hidePill();
    }
}

function onMessageReceived(index) {
    const ctx = getContext();
    const s = settings();
    if (!s.auto || busy) return;
    const m = ctx.chat?.[index];
    if (!m || m.is_user || m.is_system) return;
    aiCount += 1;
    const every = Math.max(1, Number(s.every) || 1);
    if (aiCount % every !== 0) return;
    if (Date.now() - lastRunAt < Math.max(0, Number(s.cooldown) || 0) * 1000) return;
    if (cleanText(m.mes).length < Math.max(0, Number(s.minLen) || 0)) return;
    generateForMessage(index, { auto: true });
}

function lastAIIndex() {
    const chat = getContext().chat;
    if (!Array.isArray(chat)) return -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m && !m.is_user && !m.is_system && typeof m.mes === 'string' && m.mes.trim()) return i;
    }
    return -1;
}

/* ------------------------------------------------------------------ *
 * 消息按钮 & 菜单
 * ------------------------------------------------------------------ */

function injectMessageButtons() {
    const ctx = getContext();
    const chat = ctx.chat || [];
    for (const el of document.querySelectorAll('#chat .mes')) {
        const idx = Number(el.getAttribute('mesid'));
        if (!Number.isInteger(idx) || !chat[idx]) continue;
        const m = chat[idx];
        if (m.is_user || m.is_system) continue;
        const box = el.querySelector('.extraMesButtons');
        if (!box || box.querySelector('.ais-mes-btn')) continue;
        const btn = document.createElement('div');
        btn.className = 'mes_button ais-mes-btn fa-solid fa-wand-magic-sparkles';
        btn.title = '用自动生图台画这张';
        btn.dataset.idx = String(idx);
        box.appendChild(btn);
    }
}

function bindMessageButtonClick() {
    document.addEventListener('click', e => {
        const btn = e.target?.closest?.('.ais-mes-btn');
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const idx = Number(btn.dataset.idx);
        if (Number.isInteger(idx)) generateForMessage(idx);
    }, true);
}

function observeChat() {
    const el = document.getElementById('chat');
    if (!el || el.__aisObserved) return;
    el.__aisObserved = true;
    let timer = null;
    new MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(injectMessageButtons, 300);
    }).observe(el, { childList: true, subtree: true });
}

function addMenuItem() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu) {
        setTimeout(addMenuItem, 1500);
        return;
    }
    if (document.getElementById('ais-menu-item')) return;
    const item = document.createElement('div');
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.id = 'ais-menu-item';
    item.title = '画最后一条 AI 回复（设置在最下方扩展面板里）';
    item.innerHTML = '<div class="fa-solid fa-palette extensionsMenuExtensionButton"></div><span>画这张</span>';
    item.addEventListener('click', () => {
        const idx = lastAIIndex();
        if (idx < 0) {
            notify('没找到可画的 AI 回复', 'warning');
            return;
        }
        generateForMessage(idx);
    });
    menu.appendChild(item);
}

/* ------------------------------------------------------------------ *
 * 设置面板
 * ------------------------------------------------------------------ */

let els = {};

function setStatus(text, kind = '') {
    if (!els.status) return;
    els.status.textContent = text || '';
    els.status.className = 'ais-status' + (kind ? ' ' + kind : '');
}

function bindSetting(id, key, transform, eventName = 'change') {
    const el = document.getElementById(id);
    if (!el) return;
    const s = settings();
    if (el.type === 'checkbox') el.checked = Boolean(s[key]);
    else el.value = s[key] ?? '';
    el.addEventListener(eventName, () => {
        let v = el.type === 'checkbox' ? el.checked : el.value;
        if (transform) v = transform(v);
        settings()[key] = v;
        persist();
    });
}

async function testConnection() {
    setStatus('测试连接…');
    try {
        const r = await fetch(baseUrl() + '/api/net', { cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        let comfy = false;
        try {
            const r2 = await fetch(baseUrl() + '/comfy/system_stats', { cache: 'no-store' });
            comfy = r2.ok;
        } catch { /* ignore */ }
        if (comfy) setStatus('连接正常：生图台与 ComfyUI 都在线', 'ok');
        else setStatus('生图台在线，但 ComfyUI 没响应（8188 没开？）', 'warn');
    } catch (e) {
        setStatus('连不上生图台：' + (e?.message || e), 'err');
    }
}

function buildPanel() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) {
        setTimeout(buildPanel, 1500);
        return;
    }
    if (document.getElementById('ais-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'ais-panel';
    panel.className = 'inline-drawer';
    panel.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>自动生图台</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="ais-row">
                <label for="ais_base">生图台地址</label>
                <input id="ais_base" type="text" placeholder="${DEFAULT_BASE}">
            </div>
            <div class="ais-hint">手机填电脑的局域网地址（反代 8189），电脑本机填 http://127.0.0.1:8190。改完点“测试连接”。</div>
            <div class="ais-row">
                <label for="ais_auto">自动出图</label>
                <input id="ais_auto" type="checkbox">
                <span class="ais-hint" style="margin:0">每条 AI 回复后自动画一张（遵循下面的间隔、冷却和字数）</span>
            </div>
            <div class="ais-row">
                <label for="ais_size">画幅</label>
                <select id="ais_size">
                    <option value="portrait">竖图 832×1216（二遍后 1120×1640）</option>
                    <option value="landscape">横图 1216×832（二遍后 1640×1120）</option>
                </select>
            </div>
            <div class="ais-row">
                <label for="ais_every">每 N 条回复</label>
                <input id="ais_every" type="number" min="1" max="20" step="1">
            </div>
            <div class="ais-row">
                <label for="ais_cooldown">最短间隔(秒)</label>
                <input id="ais_cooldown" type="number" min="0" max="3600" step="5">
            </div>
            <div class="ais-row">
                <label for="ais_minlen">最少字数</label>
                <input id="ais_minlen" type="number" min="0" max="2000" step="10">
            </div>
            <div class="ais-row">
                <label for="ais_extra">额外要求</label>
                <textarea id="ais_extra" placeholder="可选，例如：镜头更近一点 / 多画手部动作（不要写人物外貌服装）"></textarea>
            </div>
            <div class="ais-btns">
                <button id="ais_test" class="ais-btn" type="button">测试连接</button>
                <button id="ais_draw_last" class="ais-btn" type="button">画最后一条回复</button>
            </div>
            <div id="ais_status" class="ais-status"></div>
            <div class="ais-hint">提示：每条 AI 消息的“⋯”菜单里也有一个魔法棒按钮，点它画那一条。出图在电脑上，电脑需开机并运行生图台。</div>
        </div>
    `;
    host.appendChild(panel);
    els.status = document.getElementById('ais_status');

    bindSetting('ais_base', 'base', v => String(v || '').trim());
    bindSetting('ais_auto', 'auto', null);
    bindSetting('ais_size', 'size', null);
    bindSetting('ais_every', 'every', v => Math.max(1, parseInt(v, 10) || 1));
    bindSetting('ais_cooldown', 'cooldown', v => Math.max(0, parseInt(v, 10) || 0));
    bindSetting('ais_minlen', 'minLen', v => Math.max(0, parseInt(v, 10) || 0));
    bindSetting('ais_extra', 'extra', v => String(v || ''), 'input');

    document.getElementById('ais_test').addEventListener('click', testConnection);
    document.getElementById('ais_draw_last').addEventListener('click', () => {
        const idx = lastAIIndex();
        if (idx < 0) {
            notify('没找到可画的 AI 回复', 'warning');
            return;
        }
        generateForMessage(idx);
    });
}

/* ------------------------------------------------------------------ *
 * 初始化
 * ------------------------------------------------------------------ */

jQuery(async () => {
    try {
        settings();
        buildPanel();
        addMenuItem();
        bindMessageButtonClick();
        observeChat();
        injectMessageButtons();

        eventSource.on(event_types.MESSAGE_RECEIVED, index => {
            try { onMessageReceived(index); } catch (e) { console.error(LOG, e); }
        });
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, () => {
            setTimeout(injectMessageButtons, 0);
        });
        eventSource.on(event_types.CHAT_CHANGED, () => {
            aiCount = 0;
            lastRunAt = 0;
            setTimeout(injectMessageButtons, 200);
        });

        setTimeout(injectMessageButtons, 1500);
        console.log(LOG, '已加载 v0.1.0');
    } catch (e) {
        console.error(LOG, '初始化失败', e);
    }
});
