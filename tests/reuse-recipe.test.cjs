
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const noop = () => {};
const flush = () => new Promise(setImmediate);

async function fixture() {
    let ui;
    let baseFeedback = '原仓库意见';
    let chatId = 'chat';
    let failNext = false;
    const events = [];
    const requests = [];
    const listeners = new Map();
    const info = id => ({ send_date: id, gen_started: id, extra: {} });
    const reply = {
        name: 'assistant', is_user: false, mes: '稿 A', swipe_id: 0,
        swipes: ['稿 A', '其他候选'], swipe_info: [info('a'), info('other')], ...info('a'),
    };
    const ctx = {
        chat: [{ is_user: true, mes: '用户输入' }, reply],
        characterId: 0, getCurrentChatId: () => chatId, mainApi: 'openai',
        extensionSettings: { rewrite_writer: { auto: false, feedback: '默认意见', feedbackEntries: [], bundledFeedbackVersion: 2 } },
        extensionPrompts: {},
        setExtensionPrompt(key, text, _type, _depth, _scan, role) { this.extensionPrompts[key] = { text, role }; },
        substituteParams: text => text,
        saveChat: async () => {}, saveSettingsDebounced: noop, addOneMessage: noop,
        eventTypes: new Proxy({}, { get: (_target, key) => key }),
        eventSource: {
            on(type, listener) { listeners.set(type, [...(listeners.get(type) ?? []), listener]); },
            removeListener: noop,
            async emit(type, ...args) {
                events.push(type);
                for (const listener of listeners.get(type) ?? []) await listener(...args);
            },
        },
        swipe: {
            async to(_event, _direction, { forceMesId: index, forceSwipeId: slot }) {
                const message = ctx.chat[index];
                message.swipe_id = slot;
                if (slot < message.swipes.length) {
                    Object.assign(message, structuredClone(message.swipe_info[slot]), { mes: message.swipes[slot] });
                    return ctx.eventSource.emit('MESSAGE_SWIPED', index);
                }
                await ctx.eventSource.emit('MESSAGE_SWIPED', index);
                await ctx.eventSource.emit('GENERATION_STARTED', 'swipe', {});
                requests.push(Object.values(ctx.extensionPrompts).map(({ text, role }) => [role, text]));
                if (failNext) {
                    failNext = false;
                    const last = message.swipes.length - 1;
                    Object.assign(message, structuredClone(message.swipe_info[last]), { swipe_id: last, mes: message.swipes[last] });
                    throw new Error('mock generation failed');
                }
                Object.assign(message, info('generated-' + slot), { mes: '生成稿 ' + slot });
                message.swipes[slot] = message.mes;
                await ctx.eventSource.emit('MESSAGE_RECEIVED', index, 'swipe');
            },
        },
    };
    const doc = { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, addEventListener: noop, removeEventListener: noop };
    const context = vm.createContext({
        structuredClone, setTimeout, document: doc, window: doc, jQuery: callback => callback(),
        $: () => ({ on: noop, off: noop }), sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        console: { error: noop, warn: noop }, toastr: { info: noop, warning: noop },
    });
    const stubs = {
        '../../../../script.js': { extension_prompt_types: { IN_CHAT: 1 }, extension_prompt_roles: { ASSISTANT: 'assistant', USER: 'user' },
            is_send_press: false, isChatSaving: false, swipeState: 'none', redisplayChat: async () => {} },
        '../../../extensions.js': { getContext: () => ctx },
        '../../../constants.js': { SWIPE_DIRECTION: { LEFT: 'left', RIGHT: 'right' }, SWIPE_SOURCE: { SWIPE_PICKER: 'picker' }, SWIPE_STATE: { SWIPING: 'swiping', EDITING: 'editing' } },
        '../../../chats.js': { hasPendingFileAttachment: () => false },
        '../../regex/engine.js': { getRegexedString: text => text, regex_placement: { AI_OUTPUT: 'ai', USER_INPUT: 'user' } },
        './ui.js': { createRewriteUI: config => { ui = config; return { install: noop, sync: noop, refresh: noop }; } },
        './model-routing.js': { createModelRouting: () => ({ acquire: () => ({ label: 'mock', release: noop }) }) },
        './feedback-library.js': { normalizeEntry: x => x, ensureFeedbackLibrary: () => false, composedFeedback: () => ({ text: baseFeedback }), rebindCharacter: () => false },
        './background-scheduler.js': { createBackgroundScheduler: () => ({ cancel: noop, request: noop }), disposeBackgroundDelays: noop },
    };
    const modules = new Map();
    for (const name of ['index.js', 'inplace-rewrite.js', 'revisions.js']) {
        const source = fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8');
        modules.set('./' + name, new vm.SourceTextModule(source, { context, identifier: name }));
    }
    for (const [name, exports] of Object.entries(stubs)) {
        modules.set(name, new vm.SyntheticModule(Object.keys(exports), function () {
            for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        }, { context }));
    }
    const index = modules.get('./index.js');
    await index.link(name => { assert.ok(modules.has(name), name); return modules.get(name); });
    await index.evaluate();
    await flush();
    return {
        ctx, reply, events, requests, ui,
        setBase: text => { baseFeedback = text; },
        setChat: async id => { chatId = id; await ctx.eventSource.emit('CHAT_CHANGED'); },
        fail: () => { failNext = true; },
        quick: (text, mode = 'append') => ui.onQuickChange(ui.getView().reply, { text, mode }),
        jump: slot => ui.onJump(ui.getView().reply, slot),
        async run(reuse = false) {
            events.length = 0;
            await (reuse ? ui.onReuseRecipe(ui.getView().reply) : ui.onRewrite(ui.getView().reply));
            for (let i = 0; i < 30 && ui.getView().busy; i++) await flush();
            assert.equal(ui.getView().busy, false);
            assert.deepEqual(Object.keys(ctx.extensionPrompts), []);
        },
    };
}

const prompt = (draft, feedback) => [['assistant', draft], ['user', feedback]];
const withQuick = (base, quick) => base + '\n\n【本轮即时修改意见（最高优先级）】\n' + quick;

test('reuse follows the last rewrite, preserves its quick feedback and uses the current library', async () => {
    const app = await fixture();
    assert.equal(app.ui.getView().canReuseRecipe, false);
    app.quick('A 的旧意见');
    await app.run();
    assert.equal(app.ui.getView().canReuseRecipe, true);
    assert.deepEqual(app.requests.at(-1), prompt('稿 A', withQuick('原仓库意见', 'A 的旧意见')));

    await app.jump(0);
    app.quick('后来编辑过的 A 意见');
    await app.jump(1);
    app.quick('其他候选的意见', 'replace');
    app.setBase('新的仓库意见');
    await app.run(true);
    assert.deepEqual(app.requests.at(-1), prompt('稿 A', withQuick('新的仓库意见', 'A 的旧意见')));
    assert.deepEqual(app.events.filter(e => ['MESSAGE_SWIPED', 'MESSAGE_RECEIVED', 'MESSAGE_UPDATED'].includes(e)),
        ['MESSAGE_SWIPED', 'MESSAGE_RECEIVED', 'MESSAGE_UPDATED']);
    assert.equal(app.reply.extra.auto_rewrite_revision.sourceSwipe, 0);

    await app.jump(1);
    await app.run();
    await app.jump(0);
    await app.run(true);
    assert.deepEqual(app.requests.at(-1), prompt('其他候选', '其他候选的意见'));
    assert.equal(app.reply.extra.auto_rewrite_revision.sourceSwipe, 1);
});

test('failed reuse retains the previous recipe, and replaced source, new floors and chat changes invalidate it', async () => {
    const app = await fixture();
    app.quick('只用这条', 'replace');
    await app.run();
    await app.jump(1);
    app.fail();
    await app.run(true);
    assert.equal(app.reply.swipe_id, 1);
    assert.equal(app.ui.getView().canReuseRecipe, true);
    await app.run(true);
    assert.deepEqual(app.requests.at(-1), prompt('稿 A', '只用这条'));

    app.reply.swipe_info[0].gen_started = 'replacement';
    assert.equal(app.ui.getView().canReuseRecipe, false);
    await app.jump(1);
    await app.run();
    assert.equal(app.ui.getView().canReuseRecipe, true);
    app.ctx.chat.push({ ...app.reply, extra: {} });
    assert.equal(app.ui.getView().canReuseRecipe, false);
    app.ctx.chat.pop();
    assert.equal(app.ui.getView().canReuseRecipe, false);

    await app.run();
    await app.setChat('another');
    await app.setChat('chat');
    assert.equal(app.ui.getView().canReuseRecipe, false);
});
