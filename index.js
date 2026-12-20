/**
 * 自动生图台 · SillyTavern 扩展 v0.6.0
 *
 * 聊天剧情 -> 生图台写提示词 + 维护角色外貌库 -> 按剧情人物/场景出图 -> 图片内嵌回对应楼层
 *
 * 电脑端依赖：ComfyUI(8188) + 生图台(8190) + lan_proxy(8189)，模型 blkstyle_v2_ep008.safetensors
 */

import { extension_settings } from '../../../extensions.js';
import { getContext } from '../../../st-context.js';
import { eventSource, event_types } from '../../../events.js';

const MODULE = 'auto_image_studio';
const LOG = '[自动生图台]';
const VERSION = '0.6.0';
const DEFAULT_BASE = 'http://192.168.1.4:8189';

const DEFAULT_SUBJECT =
    '1girl, mature female, solo, short black hair, bob cut, blunt bangs, red eyes, ' +
    'detailed face, detailed eyes, black off-shoulder dress, long sleeves, high slit';
const DEFAULT_SCENE = 'indoor, library, bookshelf, window, warm sunlight, backlighting';

const NEG_BASE =
    'out of frame, cropped, face cut off, head out of frame, worst quality, low quality, lowres, ' +
    'bad anatomy, bad hands, extra digits, extra limbs, missing fingers, fused fingers, mutated, ' +
    'deformed, watermark, signature, text, jpeg artifacts, blurry, multiple views, plastic, 3d render, ' +
    'smile, smiling, grin, smirk, laughing, happy expression, teeth, ' +
    'cel shading, flat color, vivid colors, 3d render, plastic, deformed face, bad face, ' +
    'asymmetrical eyes, cross-eyed, ugly, extra people, duplicate character';

// 只在角色本身是成熟体型时才压幼态，避免少女/萝莉角色被压成熟女
const NEG_YOUNG = 'child, loli, teen, young, petite';

/* ------------------------------------------------------------------ *
 * 工作流模板（job 接口同生图台 gloss 档）
 * ------------------------------------------------------------------ */

const WF_TEMPLATE = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-XL-v1.0.safetensors' } },
    2: {
        class_type: 'CLIPTextEncode',
        inputs: {
            text: 'warmgloss, %subject%, %scene%, film grain, painterly, %prompt%',
            clip: ['12', 1],
        },
    },
    3: {
        class_type: 'CLIPTextEncode',
        inputs: { text: '%negative%', clip: ['12', 1] },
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
 * 提示词规范
 * ------------------------------------------------------------------ */

const SPEC_FOR_SERVER = [
    '【本次任务】上面是一段聊天剧情。从里面挑一个最适合画成一张图的瞬间（优先最后一段），写成一张图的提示词。',
    '【禁止重复写】画面的人数与外貌、当前服装、场景、画风都由外部（角色库、剧情分析、工作流）提供。你只负责这个画面的动作。',
    '【只写这些】核心动作 -> 辅助姿态 -> 景别 -> 视线 -> 冷脸表情 -> 手部道具/局部。合计 6~16 个英文小写 danbooru 短 tag，逗号分隔，多词用空格。',
    '【绝对不能写】人数词(1girl/solo/2girls/1boy/mature female/woman等)；任何发型发色瞳色体型词；任何服装词；任何场景光线画风质量词(library/bookshelf/window/sunlight/warm/painterly/masterpiece等)；任何笑容类词(smile/smiling/grin/smirk/laughing/happy/blush/open mouth)。',
    '【景别】只写一个：close-up / upper body / medium shot / cowboy shot / full body / wide shot，且要容得下动作（坐姿、涉及腿、跪姿至少 medium shot 或 full body）。',
    '【视线】只写一个：looking at viewer / looking away / looking down / looking up / looking back / closed eyes。',
    '【表情】只写一个冷脸词：expressionless / serious / frown / pout / half-closed eyes。',
    '【输出】prompt 填这些 tag，negative 留空字符串，note 一句话中文。',
].join('\n');

const SPEC_FOR_ST = [
    '你是 danbooru tag 编写员。把下面的聊天剧情挑一个最适合画的瞬间，写成一张图的姿势提示词。',
    '人数外貌、服装、场景、画风由外部（角色库和剧情分析）提供，禁止输出：人数词、发型发色瞳色体型、服装、场景、光线、画风、质量词、任何笑容词。',
    '只写：核心动作 -> 辅助姿态 -> 一个景别(close-up/upper body/medium shot/cowboy shot/full body/wide shot) -> 一个视线(looking at viewer/looking away/looking down/looking at viewer等) -> 一个冷脸表情(expressionless/serious/frown/pout/half-closed eyes) -> 手部道具。',
    '6~16 个英文小写 tag，逗号分隔。只输出这一行 tag，不要解释、不要引号、不要换行。',
].join('\n');

// 只允许姿势/景别/视线/表情/道具：过滤掉模型多写的冲突词
const POSE_FORBIDDEN = [
    /\b(1girl|1boy|1other|2girls|2boys|3girls|multiple girls|multiple boys|solo|mature female|woman|women|female|male|girl|boy|loli|child)\b/i,
    /\bhair\b|bangs|\bbob cut\b|ponytail|twintails?|braids?|ahoge/i,
    /\b(black|red|blue|green|brown|blonde|white|silver|grey|gray|pink|purple|orange|golden|amber) (hair|eyes)\b/i,
    /\bdress(es|ed)?\b|off[- ]shoulder|long sleeves?|high slit|uniform|skirt|shirt|clothes|clothing|outfit/i,
    /\b(library|bookshelf|bookshelves|bookcase|indoor|window|sunlight|backlighting|backlight|film grain|warm light|warm lighting|warm sunlight|sunbeam|sunbeams)\b/i,
    /\b(smile|smiling|grin|smirk|laughing|happy|blush|blushing|open mouth|teeth|seductive|cheerful)\b/i,
    /\b(masterpiece|best quality|high quality|very aesthetic|absurdres|highres|detailed|4k|8k|cinematic|bokeh|depth of field|soft shading|semi-realistic|warmgloss|painterly)\b/i,
];

const ANALYZE_SYSTEM = `你是剧情插画的角色与画面分析员。输入可能包含【当前角色卡】【上一段剧情】【剧情正文】。读完后只输出一个 JSON 对象，不要解释、不要 markdown、不要代码块。
输出格式：
{"characters":[{"name":"角色的名字","aliases":["别名或称呼"],"gender":"female|male|other","appearance":"英文 danbooru 外貌 tag","outfit":"英文 danbooru 当前服装 tag"}],"lead":{"gender":"female|male|other","appearance":"英文 danbooru 外貌 tag","outfit":"英文 danbooru 当前服装 tag"},"scene":"英文 danbooru 场景/光线 tag","size":"portrait|landscape"}
规则：
1. characters 收录【剧情正文】里实际在场、有专有名（人名）的角色，【当前角色卡】对应的主角也算在场角色（名字用角色卡里的名字）；旁白、群体、路人、以及“她/他/少女/银发少女/男人”这类通称不收录，通称主体只写进 lead。没有就输出空数组 []。
2. appearance 只写固定外貌：体型、发色发型、瞳色、脸型、肤色、年龄感、兽耳/角/伤疤等永久特征。用英文小写 danbooru 短 tag，逗号分隔。例如：mature female, short black hair, bob cut, blunt bangs, red eyes, large breasts。不要写服装、表情、动作、场景、画风、质量词。
3. outfit 只写当前这场戏穿的衣服，英文短 tag，例如：black off-shoulder dress, long sleeves, high slit。
4. 如果【已知角色档案】里已有同名角色，appearance 必须原样照抄档案里的值，不要改写；如果档案里 appearance 为空，或档案里没有这个角色，就从【当前角色卡】和【剧情正文】里找外貌、年龄、体型、发色、瞳色、服装描写来填写。角色卡设定是重要依据。
5. lead 是这个画面里要画的主体人物（只有一个人时就是他/她），即使没名字、只用“她/他/少女/男人”指代也要填。外貌和服装优先从【剧情正文】【当前角色卡】【已知角色档案】里找；若所有来源都完全没写，按角色气质给一套合理、常见的外貌和当场合身的服装，不要留空、不要写 unknown。lead 的性别必须判断。
6. scene 只写当前场景与光线：地点、室内/室外、时间、天气、光源，最多 8 个英文小写 danbooru tag，逗号分隔，例如：indoor, library, bookshelf, window, warm sunlight, backlighting 或 outdoor, rainy night, street, neon lights, wet ground。优先按剧情，其次按【当前角色卡】的场景设定；剧情没明说就给一个与动作、人物关系相称的常见场景（例如 indoor, bedroom, soft lighting 或 indoor, living room, sofa, evening），不要留空。不写人物、动作、服装、画风、质量词。
7. size：画面更适合竖构图 portrait 还是横构图 landscape。
8. name 必须用剧情原文里的名字。
【已知角色档案】
%known%`;

/* ------------------------------------------------------------------ *
 * 设置
 * ------------------------------------------------------------------ */

const DEFAULT_SETTINGS = {
    base: DEFAULT_BASE,
    auto: true,
    every: 1,
    cooldown: 45,
    minLen: 60,
    size: 'portrait',
    extra: '',
    lastTags: '',
    autoPool: true,
    personMode: 'story',
    sceneMode: 'story',
    scene: DEFAULT_SCENE,
    pool: [],
};

function settings() {
    if (!extension_settings[MODULE]) {
        extension_settings[MODULE] = structuredClone(DEFAULT_SETTINGS);
    }
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (extension_settings[MODULE][k] === undefined) {
            extension_settings[MODULE][k] = structuredClone(v);
        }
    }
    if (!Array.isArray(extension_settings[MODULE].pool)) {
        extension_settings[MODULE].pool = [];
    }
    return extension_settings[MODULE];
}

function persist() {
    try {
        getContext().saveSettingsDebounced();
    } catch { /* ignore */ }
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

function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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
    while (/\(([^()]+):[\d.]+\)/.test(s)) {
        s = s.replace(/\(([^()]+):[\d.]+\)/g, '$1');
    }
    s = s.replace(/^[()\s]+|[()\s]+$/g, '');
    s = s.replace(/^["'`]+|["'`]+$/g, '');
    return s.trim();
}

function filterPoseTags(raw) {
    const seen = new Set();
    const out = [];
    for (const piece of String(raw || '').split(/[,\n，]+/)) {
        const t = cleanTagToken(piece);
        if (!t) continue;
        if (POSE_FORBIDDEN.some(re => re.test(t))) continue;
        const key = t.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(t);
        if (out.length >= 18) break;
    }
    return out;
}

// 外貌/服装字段的清洗：不套姿势过滤，只清掉明显不该出现的词
const FIELD_FORBIDDEN = /\b(smile|smiling|grin|laughing|happy|blush|masterpiece|best quality|absurdres|highres|warmgloss|painterly)\b/i;

function cleanFieldTags(raw) {
    const seen = new Set();
    const out = [];
    for (const piece of String(raw || '').split(/[,\n，]+/)) {
        const t = cleanTagToken(piece);
        if (!t) continue;
        if (/^(unknown|none|null|n\/?a|undefined|无|未知|不详)$/i.test(t)) continue;
        if (FIELD_FORBIDDEN.test(t)) continue;
        const key = t.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(t);
        if (out.length >= 24) break;
    }
    return out.join(', ');
}

function parseJsonLoose(raw) {
    let s = String(raw || '');
    s = s.replace(/<think(?:ing)?\b[\s\S]*?<\/think(?:ing)?>/gi, '');
    s = s.replace(/```[a-z]*\s*/gi, '').replace(/```/g, '').trim();
    const i = s.indexOf('{');
    const j = s.lastIndexOf('}');
    if (i < 0 || j <= i) throw new Error('模型没有返回 JSON');
    return JSON.parse(s.slice(i, j + 1));
}

/* ------------------------------------------------------------------ *
 * 角色外貌库
 * ------------------------------------------------------------------ */

const ALIAS_BAD = new Set(['她', '他', '它', '你', '我', '她们', '他们', '大家', '众人', '自己', '对方', '那人', '这人']);

function poolEntries() {
    return settings().pool;
}

function matchPoolByText(text) {
    const pool = poolEntries();
    return pool.filter(e => e && e.name && (
        text.includes(e.name) || (Array.isArray(e.aliases) && e.aliases.some(a => a && a.length >= 2 && !ALIAS_BAD.has(a) && text.includes(a)))
    ));
}

function knownPoolPrompt(text) {
    const known = matchPoolByText(text);
    if (!known.length) return '（无）';
    return known.slice(0, 8).map(e =>
        `- ${e.name} | gender: ${e.gender || 'female'} | appearance: ${e.appearance || '（未记录）'} | outfit: ${e.outfit || '（未记录）'}`
    ).join('\n');
}

// 通称（少女、银发少女、男人…）不算角色名，不进角色池
const GENERIC_NAME = /^.{0,6}(少女|少年|女孩|男孩|女人|男人|女子|男子|女生|男生|老人|老者|孩子|女郎|小姐|先生|陌生人|路人)$/;

function mergePool(extracted) {
    const pool = poolEntries();
    const touched = [];
    for (const raw of extracted || []) {
        const name = String(raw?.name || '').trim();
        if (!name || GENERIC_NAME.test(name)) continue;
        const aliases = (Array.isArray(raw.aliases) ? raw.aliases : [])
            .map(x => String(x || '').trim())
            .filter(x => x && x !== name && !ALIAS_BAD.has(x))
            .slice(0, 8);
        let e = pool.find(x =>
            x.name === name ||
            (Array.isArray(x.aliases) && x.aliases.includes(name)) ||
            aliases.includes(x.name)
        );
        const gender = raw.gender === 'male' ? 'male' : (raw.gender === 'other' ? 'other' : 'female');
        const app = cleanFieldTags(raw.appearance);
        const outfit = cleanFieldTags(raw.outfit);
        if (!e) {
            e = {
                id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                name,
                aliases,
                gender,
                appearance: app,
                outfit,
                updatedAt: Date.now(),
            };
            pool.push(e);
        } else {
            if (!e.appearance && app) e.appearance = app;
            if (outfit) e.outfit = outfit;
            if (!e.gender) e.gender = gender;
            e.aliases = Array.from(new Set([...(e.aliases || []), ...aliases])).filter(x => x && x !== e.name && !ALIAS_BAD.has(x)).slice(0, 10);
            e.updatedAt = Date.now();
        }
        touched.push(e);
    }
    if (touched.length) persist();
    return touched;
}

function resolvePresent(analysisChars, text) {
    const pool = poolEntries();
    const names = (analysisChars || []).map(c => String(c?.name || '').trim()).filter(Boolean);
    const found = [];
    for (const n of names) {
        const e = pool.find(x => x.name === n || (Array.isArray(x.aliases) && x.aliases.includes(n)));
        if (e && !found.includes(e)) found.push(e);
    }
    if (found.length) return found.slice(0, 3);
    return matchPoolByText(text).slice(0, 3);
}

function buildSubject(chars) {
    if (!chars || !chars.length) return '';
    const list = chars.slice(0, 3);
    if (list.length === 1) {
        const c = list[0];
        const head = c.gender === 'male' ? '1boy, solo' : '1girl, solo';
        return [head, c.appearance, c.outfit].filter(Boolean).join(', ');
    }
    const girls = list.filter(c => c.gender !== 'male').length;
    const boys = list.filter(c => c.gender === 'male').length;
    const head = [];
    if (girls) head.push(girls > 1 ? `${girls}girls` : '1girl');
    if (boys) head.push(boys > 1 ? `${boys}boys` : '1boy');
    if (girls > 1) head.push('multiple girls');
    if (boys > 1) head.push('multiple boys');
    const body = list.map(c => [c.appearance, c.outfit].filter(Boolean).join(', ')).filter(Boolean);
    return [head.join(', '), ...body].filter(Boolean).join(', ');
}

// 没有具名角色时，用分析结果里的主体人物拼外貌；没给外貌则返回空串
function buildLeadSubject(lead) {
    if (!lead || typeof lead !== 'object') return '';
    const app = cleanFieldTags(lead.appearance);
    const outfit = cleanFieldTags(lead.outfit);
    if (!app && !outfit) return '';
    const gender = lead.gender === 'male' ? '1boy, solo' : (lead.gender === 'other' ? '1other, solo' : '1girl, solo');
    return [gender, app, outfit].filter(Boolean).join(', ');
}

// 按设置决定这一张图的主体、人数、场景，以及是否保留幼态特征
// 人物不兜底：按剧情模式分析不出人物时直接抛错，绝不用默认黑短发顶替
function resolveFigure(analysis, present, st, analysisError) {
    const fixedPerson = st.personMode === 'fixed';
    let subject = fixedPerson ? DEFAULT_SUBJECT : '';
    let count = 1;
    let note = '';
    if (!fixedPerson) {
        if (present.length) {
            const usable = present.filter(c => cleanFieldTags(c.appearance) || cleanFieldTags(c.outfit));
            if (usable.length) {
                subject = buildSubject(usable);
                count = usable.length;
            }
        }
        if (!subject) {
            subject = buildLeadSubject(analysis?.lead);
        }
        if (!subject) {
            const why = analysisError
                ? '剧情分析失败（' + analysisError + '）'
                : (analysis ? '剧情里没分析出可画的人物外貌' : '没拿到剧情分析结果');
            throw new Error('不出图：' + why + '。可在设置的角色池里手动添加该角色，再点“重试”');
        }
        if (analysisError && present.length) {
            note = '剧情分析失败，用了角色池里已有的档案';
        }
    }
    let scene;
    if (st.sceneMode === 'fixed') {
        scene = String(st.scene || '').trim() || DEFAULT_SCENE;
    } else {
        scene = (analysis?.scene || '').trim();
        if (!scene) {
            scene = 'indoor, soft lighting';
            note = (note ? note + '；' : '') + '剧情没给场景，用了中性室内光线';
        }
    }
    const young = !/\b(mature|milf|adult|older|aged)\b/i.test(subject);
    return { subject, count, scene, young, note };
}

/* ------------------------------------------------------------------ *
 * 剧情分析 & 提示词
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

// 分析专用：多带上一段剧情 + 当前角色卡设定（角色外貌/场景常写在角色卡里，不在每段正文里）
function buildAnalyzeText(ctx, index) {
    const chat = ctx.chat || [];
    const msg = chat[index];
    const parts = [];
    const prev = chat[index - 1];
    let prevAI = '';
    if (prev && prev.is_user && typeof prev.mes === 'string') {
        const u = cleanText(prev.mes);
        if (u) parts.push('用户：' + u.slice(-400));
    }
    const prevMsg = chat[index - 2];
    if (prevMsg && !prevMsg.is_user && typeof prevMsg.mes === 'string') {
        prevAI = cleanText(prevMsg.mes);
        if (prevAI) parts.push('【上一段剧情】\n' + prevAI.slice(-700));
    }
    const cur = cleanText(msg?.mes || '');
    try {
        const chars = Array.isArray(ctx.characters) ? ctx.characters : [];
        const picked = [];
        if (ctx.groupId) {
            for (const c of chars) {
                if (c && c.name && (cur.includes(c.name) || prevAI.includes(c.name))) picked.push(c);
            }
            if (picked.length > 3) picked.length = 3;
        } else {
            const card = chars[Number(ctx.characterId)];
            if (card) picked.push(card);
        }
        for (const card of picked) {
            const info = [];
            if (card.name) info.push('名字：' + card.name);
            if (card.description) info.push('设定：' + cleanText(card.description).slice(0, 1500));
            if (card.scenario) info.push('场景设定：' + cleanText(card.scenario).slice(0, 500));
            if (info.length) parts.push('【当前角色卡】\n' + info.join('\n'));
        }
    } catch { /* ignore */ }
    parts.push('【剧情正文】\n' + cur.slice(-1600));
    return parts.join('\n\n');
}

// 让生图台服务端（DeepSeek 最低档）分析剧情；不依赖酒馆当前挂的模型
async function analyzeFromServer(sys, text) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    let res;
    try {
        res = await fetch(baseUrl() + '/api/analyze', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ system: sys, text }),
            signal: ctrl.signal,
        });
    } catch (e) {
        throw new Error('连不上生图台分析接口：' + (e?.message || e));
    } finally {
        clearTimeout(timer);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) {
        throw new Error(data?.error || ('生图台分析接口 HTTP ' + res.status));
    }
    return String(data.content || '');
}

async function analyzeStory(text) {
    const ctx = getContext();
    const knownContext = text + ' ' + (ctx.name2 || '');
    const sys = ANALYZE_SYSTEM.replace('%known%', knownPoolPrompt(knownContext));
    let raw = '';
    try {
        raw = await analyzeFromServer(sys, text);
    } catch (serverErr) {
        console.warn(LOG, '生图台分析失败，改试酒馆当前模型', serverErr);
        if (typeof ctx.generateRaw !== 'function') {
            throw new Error('剧情分析失败：' + (serverErr?.message || serverErr));
        }
        try {
            raw = await ctx.generateRaw({
                systemPrompt: sys,
                prompt: '【剧情片段】\n' + text,
                responseLength: 700,
                quietToLoud: false,
            });
        } catch (stErr) {
            throw new Error('剧情分析失败（生图台：' + (serverErr?.message || serverErr) +
                '；酒馆模型：' + (stErr?.message || stErr) + '）');
        }
    }
    const data = parseJsonLoose(raw);
    const characters = Array.isArray(data.characters) ? data.characters : [];
    const size = data.size === 'landscape' ? 'landscape' : 'portrait';
    const lead = data.lead && typeof data.lead === 'object' && !Array.isArray(data.lead) ? data.lead : null;
    const scene = cleanFieldTags(data.scene);
    return { characters, size, lead, scene };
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
    const tags = filterPoseTags(data.prompt || '');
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
    const tags = filterPoseTags(line);
    if (!tags.length) throw new Error('酒馆模型没写出可用的 tag');
    return tags;
}

async function buildTags(text) {
    try {
        return await tagsFromServer(text);
    } catch (e) {
        console.warn(LOG, '生图台写提示词失败，改试酒馆当前模型', e);
        try {
            return await tagsFromST(text);
        } catch (e2) {
            throw new Error(e?.message || e2?.message || String(e2));
        }
    }
}

/* ------------------------------------------------------------------ *
 * ComfyUI（经生图台 /comfy 代理）
 * ------------------------------------------------------------------ */

function buildNegative(count, opts = {}) {
    let neg = NEG_BASE;
    if (!opts.young) neg += ', ' + NEG_YOUNG;
    if (count <= 1) return neg;
    return neg
        .replace(/\s*,\s*extra people\b/gi, '')
        .replace(/\s*,\s*duplicate character\b/gi, '');
}

function buildWorkflow({ subject, scene, tags, w, h, seed, count, young }) {
    const wf = structuredClone(WF_TEMPLATE);
    wf['2'].inputs.text = wf['2'].inputs.text
        .replace('%subject%', subject)
        .replace('%scene%', scene)
        .replace('%prompt%', tags);
    wf['3'].inputs.text = buildNegative(count, { young });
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

/* ------------------------------------------------------------------ *
 * 楼层内嵌图
 * ------------------------------------------------------------------ */

function messageImages(msg) {
    return Array.isArray(msg?.extra?.auto_image_studio?.images) ? msg.extra.auto_image_studio.images : [];
}

async function attachImage(ctx, index, info, replaceId) {
    const msg = ctx.chat[index];
    if (!msg) throw new Error('消息不存在');
    if (!msg.extra || typeof msg.extra !== 'object') msg.extra = {};
    const slot = msg.extra.auto_image_studio || (msg.extra.auto_image_studio = {});
    if (!Array.isArray(slot.images)) slot.images = [];
    slot.lastError = null;
    const id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const entry = { id, ...info };
    if (replaceId) {
        const at = slot.images.findIndex(x => x.id === replaceId);
        if (at >= 0) slot.images[at] = entry;
        else slot.images.push(entry);
    } else {
        slot.images.push(entry);
    }
    if (typeof ctx.saveChat === 'function') await ctx.saveChat();
    renderImageCards();
}

// 出图失败时把原因记到这一楼，渲染成楼层里的错误条，手机上也看得见
async function recordError(ctx, index, message) {
    const msg = ctx.chat?.[index];
    if (!msg) return;
    if (!msg.extra || typeof msg.extra !== 'object') msg.extra = {};
    const slot = msg.extra.auto_image_studio || (msg.extra.auto_image_studio = {});
    slot.lastError = { message: String(message || '未知错误'), ts: Date.now() };
    if (typeof ctx.saveChat === 'function') {
        try { await ctx.saveChat(); } catch { /* ignore */ }
    }
    renderImageCards();
}

async function clearError(ctx, index) {
    const msg = ctx.chat?.[index];
    if (!msg?.extra?.auto_image_studio) return;
    msg.extra.auto_image_studio.lastError = null;
    if (typeof ctx.saveChat === 'function') {
        try { await ctx.saveChat(); } catch { /* ignore */ }
    }
    renderImageCards();
}

function closeLightbox() {
    document.removeEventListener('keydown', onLightboxKey);
    document.getElementById('ais-lightbox')?.remove();
}

function onLightboxKey(e) {
    if (e.key === 'Escape') closeLightbox();
}

function openLightbox(src) {
    if (!src) return;
    closeLightbox();
    const lb = document.createElement('div');
    lb.id = 'ais-lightbox';
    lb.setAttribute('role', 'dialog');
    lb.setAttribute('aria-label', '图片放大');
    lb.innerHTML = `
        <button type="button" class="ais-lb-close" aria-label="返回聊天">
            <span class="ais-lb-arrow">←</span> 返回
        </button>
        <img src="${escapeHtml(src)}" alt="放大图">
    `;
    lb.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        closeLightbox();
    });
    lb.querySelector('img')?.addEventListener('click', e => e.stopPropagation());
    document.body.appendChild(lb);
    document.addEventListener('keydown', onLightboxKey);
}

async function removeImage(ctx, index, id) {
    const msg = ctx.chat[index];
    const images = msg?.extra?.auto_image_studio?.images;
    if (!Array.isArray(images)) return;
    msg.extra.auto_image_studio.images = images.filter(x => x.id !== id);
    if (typeof ctx.saveChat === 'function') await ctx.saveChat();
    renderImageCards();
}

function renderImageCards() {
    const ctx = getContext();
    const chat = ctx.chat || [];
    for (const el of document.querySelectorAll('#chat .mes')) {
        const idx = Number(el.getAttribute('mesid'));
        if (!Number.isInteger(idx)) continue;
        const msg = chat[idx];
        const images = messageImages(msg);
        const err = msg?.extra?.auto_image_studio?.lastError || null;
        const block = el.querySelector('.mes_block');
        let box = el.querySelector('.ais-gallery');
        if ((!images.length && !err) || !block) {
            if (box) box.remove();
            continue;
        }
        if (!box) {
            box = document.createElement('div');
            box.className = 'ais-gallery';
            const textEl = block.querySelector('.mes_text');
            if (textEl && textEl.parentElement === block) {
                textEl.insertAdjacentElement('afterend', box);
            } else {
                block.appendChild(box);
            }
        }
        const sig = JSON.stringify([images.map(i => i.id), err?.message || '', err?.ts || 0]);
        if (box.dataset.sig === sig) continue;
        box.dataset.sig = sig;
        const errHtml = err ? `
            <div class="ais-error">
                <div class="ais-error-msg">没出图：${escapeHtml(err.message || '未知错误')}</div>
                <div class="ais-error-acts">
                    <button type="button" class="ais-mini" data-act="redraw" data-mes="${idx}">重试</button>
                    <button type="button" class="ais-mini" data-act="dismiss" data-mes="${idx}">隐藏</button>
                </div>
            </div>` : '';
        const cardsHtml = images.map(im => `
            <div class="ais-card" data-mes="${idx}" data-id="${escapeHtml(im.id)}">
                <button type="button" class="ais-card-img" data-act="zoom" aria-label="放大查看">
                    <img src="${escapeHtml(im.path)}" alt="插图" loading="lazy">
                </button>
                <div class="ais-card-bar">
                    <button type="button" class="ais-mini" data-act="redraw">重绘</button>
                    <button type="button" class="ais-mini" data-act="delete">删除</button>
                    <details class="ais-tags"><summary>tag</summary><div>${escapeHtml(im.tags || '')}${(im.subject || im.scene) ? `<br><br>人物：${escapeHtml(im.subject || '')}<br>场景：${escapeHtml(im.scene || '')}` : ''}${im.fallback ? `<br><span style="color:#e08a8a">⚠ ${escapeHtml(im.fallback)}</span>` : ''}</div></details>
                </div>
            </div>`).join('');
        box.innerHTML = errHtml + cardsHtml;
    }
}

function bindGalleryClicks() {
    document.addEventListener('click', async e => {
        const btn = e.target?.closest?.('.ais-gallery [data-act]');
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const card = btn.closest('.ais-card');
        const mesId = Number(btn.dataset.mes ?? card?.dataset.mes);
        const id = btn.dataset.id ?? card?.dataset.id ?? '';
        if (!Number.isInteger(mesId)) return;
        const act = btn.dataset.act;
        if (act === 'zoom') {
            const imgEl = card?.querySelector('img');
            if (imgEl) openLightbox(imgEl.currentSrc || imgEl.src);
        } else if (act === 'dismiss') {
            await clearError(getContext(), mesId);
        } else if (act === 'delete') {
            if (id) await removeImage(getContext(), mesId, id);
        } else if (act === 'redraw') {
            generateForMessage(mesId, id ? { replaceId: id } : {});
        }
    }, true);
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

        const st = settings();
        const needAnalysis = st.autoPool || st.personMode !== 'fixed' || st.sceneMode !== 'fixed';
        let analysis = null;
        let analysisError = '';
        let tags;
        if (needAnalysis) {
            const [tagsRes, analysisRes] = await Promise.allSettled([
                buildTags(text),
                analyzeStory(buildAnalyzeText(ctx, index)),
            ]);
            if (tagsRes.status === 'rejected') throw tagsRes.reason;
            tags = tagsRes.value;
            if (analysisRes.status === 'fulfilled') {
                analysis = analysisRes.value;
            } else {
                analysisError = String(analysisRes.reason?.message || analysisRes.reason || '');
                console.warn(LOG, '角色分析失败，本次沿用已有档案', analysisRes.reason);
            }
        } else {
            tags = await buildTags(text);
        }

        let present = [];
        if (analysis && analysis.characters.length) {
            if (st.autoPool) mergePool(analysis.characters);
            present = resolvePresent(analysis.characters, text);
        } else {
            present = matchPoolByText(text).slice(0, 3);
        }

        const fig = resolveFigure(analysis, present, st, analysisError);
        const { subject, count, scene, young, note: fallbackNote } = fig;

        let sizeKey = settings().size;
        if (sizeKey === 'auto') {
            sizeKey = analysis?.size === 'landscape' ? 'landscape' : 'portrait';
        }
        const [w, h] = sizeKey === 'landscape' ? [1216, 832] : [832, 1216];
        const seed = Math.floor(Math.random() * 2 ** 31);
        const wf = buildWorkflow({
            subject, scene, tags: tags.join(', '), w, h, seed, count, young,
        });

        settings().lastTags = tags.join(', ');
        persist();
        renderPool();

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
        await attachImage(ctx, index, {
            path,
            tags: tags.join(', '),
            subject,
            scene,
            fallback: fallbackNote,
            chars: st.personMode === 'fixed' ? [] : present.map(c => c.name),
            seed,
            size: sizeKey,
            ms,
            ts: Date.now(),
        }, opts.replaceId);

        setStatus(`完成 ${Math.round(ms / 1000)} 秒：${tags.join(', ')}`, 'ok');
        if (!opts.auto) notify(`画好了（${Math.round(ms / 1000)} 秒）`, 'success');
    } catch (e) {
        console.error(LOG, e);
        const msgText = e?.message || String(e);
        setStatus(msgText, 'err');
        notify(msgText, 'error');
        recordError(ctx, index, msgText);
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
        timer = setTimeout(() => {
            injectMessageButtons();
            renderImageCards();
        }, 300);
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
 * 设置面板 + 角色库界面
 * ------------------------------------------------------------------ */

let els = {};
let editingId = null;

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

function renderPool() {
    const list = document.getElementById('ais_pool_list');
    const countEl = document.getElementById('ais_pool_count');
    if (!list) return;
    const pool = poolEntries();
    if (countEl) countEl.textContent = `（${pool.length} 人）`;
    if (!pool.length) {
        list.innerHTML = '<div class="ais-hint">还没有角色。开启「自动维护角色池」后，AI 回复里出现的有名角色会自动建档；也可以手动添加。</div>';
        return;
    }
    list.innerHTML = pool.map(e => `
        <div class="ais-pool-row" data-id="${escapeHtml(e.id)}">
            <div class="ais-pool-info">
                <div class="ais-pool-name">${escapeHtml(e.name)} <span class="ais-pool-gender">${escapeHtml(e.gender || 'female')}</span></div>
                <div class="ais-pool-desc">外貌：${escapeHtml(e.appearance || '（未记录）')}</div>
                <div class="ais-pool-desc">服装：${escapeHtml(e.outfit || '（未记录）')}</div>
            </div>
            <div class="ais-pool-actions">
                <button type="button" class="ais-mini" data-pool-act="edit">编辑</button>
                <button type="button" class="ais-mini" data-pool-act="delete">删除</button>
            </div>
        </div>`).join('');
}

function openPoolEditor(id) {
    const editor = document.getElementById('ais_pool_editor');
    if (!editor) return;
    const entry = id ? poolEntries().find(e => e.id === id) : null;
    editingId = entry ? entry.id : null;
    document.getElementById('ais_pedit_name').value = entry?.name || '';
    document.getElementById('ais_pedit_gender').value = entry?.gender || 'female';
    document.getElementById('ais_pedit_appearance').value = entry?.appearance || '';
    document.getElementById('ais_pedit_outfit').value = entry?.outfit || '';
    editor.style.display = 'block';
    document.getElementById('ais_pedit_name').focus();
}

function closePoolEditor() {
    const editor = document.getElementById('ais_pool_editor');
    if (editor) editor.style.display = 'none';
    editingId = null;
}

function savePoolEditor() {
    const name = document.getElementById('ais_pedit_name').value.trim();
    if (!name) {
        notify('角色名不能为空', 'warning');
        return;
    }
    const gender = document.getElementById('ais_pedit_gender').value;
    const appearance = cleanFieldTags(document.getElementById('ais_pedit_appearance').value);
    const outfit = cleanFieldTags(document.getElementById('ais_pedit_outfit').value);
    const pool = poolEntries();
    if (editingId) {
        const e = pool.find(x => x.id === editingId);
        if (e) {
            e.name = name;
            e.gender = gender;
            e.appearance = appearance;
            e.outfit = outfit;
            e.updatedAt = Date.now();
        }
    } else {
        if (pool.some(x => x.name === name)) {
            notify('已有同名角色，直接编辑那一条就行', 'warning');
            return;
        }
        pool.push({
            id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            name,
            aliases: [],
            gender,
            appearance,
            outfit,
            updatedAt: Date.now(),
        });
    }
    persist();
    renderPool();
    closePoolEditor();
}

function bindPoolUI() {
    const list = document.getElementById('ais_pool_list');
    if (list) {
        list.addEventListener('click', async e => {
            const btn = e.target?.closest?.('[data-pool-act]');
            if (!btn) return;
            const row = btn.closest('.ais-pool-row');
            const id = row?.dataset.id;
            if (!id) return;
            const act = btn.dataset.poolAct;
            if (act === 'edit') {
                openPoolEditor(id);
            } else if (act === 'delete') {
                const entry = poolEntries().find(x => x.id === id);
                if (!entry) return;
                if (!window.confirm(`删除角色「${entry.name}」？`)) return;
                settings().pool = poolEntries().filter(x => x.id !== id);
                persist();
                renderPool();
                if (editingId === id) closePoolEditor();
            }
        });
    }
    document.getElementById('ais_pool_add')?.addEventListener('click', () => openPoolEditor(null));
    document.getElementById('ais_pool_save')?.addEventListener('click', savePoolEditor);
    document.getElementById('ais_pool_cancel')?.addEventListener('click', closePoolEditor);
    document.getElementById('ais_pool_extract')?.addEventListener('click', async () => {
        const idx = lastAIIndex();
        if (idx < 0) {
            notify('没找到可用的 AI 回复', 'warning');
            return;
        }
        const ctx = getContext();
        const text = buildAnalyzeText(ctx, idx);
        setStatus('分析剧情角色中…');
        try {
            const data = await analyzeStory(text);
            if (!data.characters.length) {
                setStatus('这段剧情里没识别到有名有姓的角色', 'warn');
                return;
            }
            mergePool(data.characters);
            renderPool();
            setStatus(`已整理 ${data.characters.length} 个角色：${data.characters.map(c => c.name).join('、')}`, 'ok');
        } catch (e) {
            setStatus('分析失败：' + (e?.message || e), 'err');
        }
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
        if (comfy) setStatus('连接正常：生图台与 ComfyUI 都在线（扩展 v' + VERSION + '）', 'ok');
        else setStatus('生图台在线，但 ComfyUI 没响应（8188 没开？）（扩展 v' + VERSION + '）', 'warn');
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
            <span class="ais-ver">v${VERSION}</span>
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
                <span class="ais-hint" style="margin:0">每条 AI 回复后自动画一张，图直接嵌在那条回复下面</span>
            </div>
            <div class="ais-row">
                <label for="ais_pool_auto">维护角色池</label>
                <input id="ais_pool_auto" type="checkbox">
                <span class="ais-hint" style="margin:0">自动识别剧情里的角色、记录外貌和当前服装，出图时套用</span>
            </div>
            <div class="ais-row">
                <label for="ais_person_mode">人物来源</label>
                <select id="ais_person_mode">
                    <option value="story">按剧情角色（角色池优先）</option>
                    <option value="fixed">固定黑短发熟女（原配方）</option>
                </select>
            </div>
            <div class="ais-hint">按剧情角色：用角色档案里的外貌和服装；剧情里的无名主角用分析出的外貌；分析不出人物时直接报错，不再用默认黑短发兜底。</div>
            <div class="ais-row">
                <label for="ais_scene_mode">场景来源</label>
                <select id="ais_scene_mode">
                    <option value="story">跟随剧情（每张自动）</option>
                    <option value="fixed">固定用下面的场景词</option>
                </select>
            </div>
            <div class="ais-row">
                <label for="ais_size">画幅</label>
                <select id="ais_size">
                    <option value="portrait">竖图 832×1216（二遍后 1120×1640）</option>
                    <option value="landscape">横图 1216×832（二遍后 1640×1120）</option>
                    <option value="auto">自动（由角色分析判断竖/横）</option>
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
                <label for="ais_scene">默认场景词</label>
                <input id="ais_scene" type="text" placeholder="${DEFAULT_SCENE}">
            </div>
            <div class="ais-hint">仅「固定用下面的场景词」时生效；跟随剧情时按剧情自动给场景，剧情没写场景时用中性室内光线。默认是暖光书房。</div>
            <div class="ais-row">
                <label for="ais_extra">额外要求</label>
                <textarea id="ais_extra" placeholder="可选，例如：镜头更近一点 / 多画手部动作（不要写人物外貌服装）"></textarea>
            </div>
            <div class="ais-btns">
                <button id="ais_test" class="ais-btn" type="button">测试连接</button>
                <button id="ais_draw_last" class="ais-btn" type="button">画最后一条回复</button>
            </div>
            <div id="ais_status" class="ais-status"></div>

            <div class="ais-section-title">角色外貌库 <span id="ais_pool_count"></span></div>
            <div id="ais_pool_list" class="ais-pool-list"></div>
            <div class="ais-btns">
                <button id="ais_pool_add" class="ais-btn" type="button">＋ 添加角色</button>
                <button id="ais_pool_extract" class="ais-btn" type="button">从最后回复提取</button>
            </div>
            <div id="ais_pool_editor" class="ais-pool-editor">
                <div class="ais-row">
                    <label for="ais_pedit_name">角色名</label>
                    <input id="ais_pedit_name" type="text" placeholder="剧情里的名字">
                </div>
                <div class="ais-row">
                    <label for="ais_pedit_gender">性别</label>
                    <select id="ais_pedit_gender">
                        <option value="female">女</option>
                        <option value="male">男</option>
                        <option value="other">其他</option>
                    </select>
                </div>
                <div class="ais-row ais-row-top">
                    <label for="ais_pedit_appearance">固定外貌</label>
                    <textarea id="ais_pedit_appearance" placeholder="英文 tag，如 mature female, short black hair, bob cut, blunt bangs, red eyes"></textarea>
                </div>
                <div class="ais-row ais-row-top">
                    <label for="ais_pedit_outfit">当前服装</label>
                    <textarea id="ais_pedit_outfit" placeholder="英文 tag，如 black off-shoulder dress, long sleeves, high slit"></textarea>
                </div>
                <div class="ais-btns">
                    <button id="ais_pool_save" class="ais-btn" type="button">保存角色</button>
                    <button id="ais_pool_cancel" class="ais-btn" type="button">取消</button>
                </div>
            </div>
            <div class="ais-hint">角色外貌库保存在酒馆设置里，同一台酒馆的所有聊天共用；出图时按剧情里出场的角色自动套用外貌与服装，单人/多人都按人数拼接。每条 AI 回复的“⋯”菜单里也有魔法棒按钮，点它单独画那一条；图下方可重绘/删除/看 tag。</div>
        </div>
    `;
    host.appendChild(panel);
    els.status = document.getElementById('ais_status');

    bindSetting('ais_base', 'base', v => String(v || '').trim());
    bindSetting('ais_auto', 'auto', null);
    bindSetting('ais_pool_auto', 'autoPool', null);
    bindSetting('ais_person_mode', 'personMode', null);
    bindSetting('ais_scene_mode', 'sceneMode', null);
    bindSetting('ais_size', 'size', null);
    bindSetting('ais_every', 'every', v => Math.max(1, parseInt(v, 10) || 1));
    bindSetting('ais_cooldown', 'cooldown', v => Math.max(0, parseInt(v, 10) || 0));
    bindSetting('ais_minlen', 'minLen', v => Math.max(0, parseInt(v, 10) || 0));
    bindSetting('ais_scene', 'scene', v => String(v || '').trim(), 'input');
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
    bindPoolUI();
    renderPool();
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
        bindGalleryClicks();
        observeChat();
        injectMessageButtons();
        renderImageCards();

        eventSource.on(event_types.MESSAGE_RECEIVED, index => {
            try { onMessageReceived(index); } catch (e) { console.error(LOG, e); }
        });
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, () => {
            setTimeout(() => {
                injectMessageButtons();
                renderImageCards();
            }, 0);
        });
        eventSource.on(event_types.CHAT_CHANGED, () => {
            aiCount = 0;
            lastRunAt = 0;
            setTimeout(() => {
                injectMessageButtons();
                renderImageCards();
            }, 200);
        });
        eventSource.on(event_types.MESSAGE_SWIPED, () => setTimeout(renderImageCards, 0));
        eventSource.on(event_types.MESSAGE_UPDATED, () => setTimeout(renderImageCards, 0));

        setTimeout(() => {
            injectMessageButtons();
            renderImageCards();
        }, 1500);
        console.log(LOG, '已加载 v' + VERSION);
    } catch (e) {
        console.error(LOG, '初始化失败', e);
    }
});
