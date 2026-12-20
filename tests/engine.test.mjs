import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collect, createState, stageFor, advance, choose, snapshot, restore, injection, parseGeneratedReply, headerMatches } from '../engine.mjs';

const header = '<nv_state>\nstage: 1\nbeat: 1/3\ngoal: notice residue\nlimit: stop at discrepancy\n</nv_state>';
const combined = header.replace('stage: 1\nbeat: 1/3', 'stage: 1 | beat: 1/3');
const prose = 'Олег заметил налёт на металле.';
const check = '<nv_check>\ncomplete: yes\noverrun: no\n</nv_check>';
const reply = (h=header, prefix='', c=check, tail='') => `${prefix}${h}\n\n${prose}\n\n${c}${tail}`;
const announcement = "I'll read the attached context file first";
const opus2 = announcement + ".The context shows Лера putting on her jacket and heading out to the barracks site. I'll write beat 1/3: the site inspection, stopping at the unexplained discrepancy.\n\n";
const opus3 = announcement + '<think>Current beat: Site inspection. Goal: record the residue.</think>\n\n';
const book = collect([{content:'<stage id="1"><beat><scene>First scene</scene></beat><beat><scene>SECRET NEXT SCENE</scene></beat><beat><scene>SECRET LAST SCENE</scene></beat><choice><option to="end">Go</option></choice></stage><stage id="end"><outcome>SECRET ENDING</outcome><end/></stage>'}]);
const state = createState('test', book);
for (const [name, raw] of [
    ['ordinary header', reply()],
    ['Opus screenshot 1: untagged announcement and combined fields', reply(combined, opus2)],
    ['Opus screenshots 2–3: announcement joined to think', reply(header, opus3)],
    ['announcement with period before reasoning', reply(header, announcement+'.\n<think>planning</think>\n')],
    ['standalone technical announcement', reply(header, "I'll write beat 1/3: the site inspection.\n")],
    ['standalone legacy combined header', reply(combined)],
    ['CRLF combined header', reply(combined.replaceAll('\n','\r\n'))],
    ['ordinary tagged reasoning', reply(header, '<think>planning</think>\n')],
    ['other supported reasoning markup', reply(header, '<analysis>plan</analysis><reasoning>plan</reasoning>')],
    ['orphan closing reasoning tag', reply(header, '</think>')],
    ['fenced header', reply('```xml\n'+header+'\n```')],
    ['tail metadata', reply(header, '', check, '\n<!--tel:time:16:42 28.10.2026-->\u200B')],
    ['multiple tail metadata comments', reply(header, '', check, '\n<!--first-->\n<!--second-->')],
    ['leading BOM and whitespace', reply(header, '\uFEFF \n')],
]) test(name, () => {
    const parsed = parseGeneratedReply(raw);
    assert.equal(parsed.valid, true, parsed.reason);
    assert.equal(headerMatches(parsed,state,book), true);
    assert.equal(parsed.check.valid,true,parsed.check.reason);
    assert.equal(parsed.check.complete,true);
    assert.equal(parsed.check.overrun,false);
    assert.equal(parsed.cleanText,prose);
});
for (const [name, raw] of [
    ['missing header', prose+'\n'+check],
    ['header inside story', 'Олег открыл дверь.\n'+reply()],
    ['unknown preface before reasoning', 'Some unrelated prose.\n<think>plan</think>'+reply()],
    ['service announcement followed by prose', announcement+'. Олег открыл дверь.\n'+reply()],
    ['unclosed reasoning', '<think>plan\n'+reply()],
    ['header only inside reasoning', '<think>'+header+'</think>'+prose+'\n'+check],
    ['unclosed header', reply(header.replace('</nv_state>',''))],
    ['duplicate state blocks', reply(header+'\n'+header)],
    ['extra closing state tag', reply(header+'\n</nv_state>')],
    ['duplicate stage field', reply(header.replace('stage: 1','stage: 1\nstage: 2'))],
    ['duplicate beat field after combined line', reply(combined.replace('goal:', 'beat: 2/3\ngoal:'))],
    ['empty goal', reply(header.replace('goal: notice residue','goal:'))],
    ['invalid beat fraction', reply(header.replace('1/3','4/3'))],
    ['oversized prefix', reply(header, announcement+'. The context shows '+'a'.repeat(900)+'.\n')],
]) test(name, () => assert.equal(parseGeneratedReply(raw).valid,false));
for (const [name,c,tail] of [
    ['missing self-check','', ''],
    ['unclosed self-check',check.replace('</nv_check>',''),''],
    ['duplicate self-check',check+'\n'+check,''],
    ['duplicate complete',check.replace('complete: yes','complete: yes\ncomplete: no'),''],
    ['empty complete',check.replace('complete: yes','complete:'),''],
    ['wrong boolean',check.replace('complete: yes','complete: maybe'),''],
    ['prose after check',check,'\nОлег продолжил.'],
    ['prose between tail comments',check,'\n<!--first-->\nОлег продолжил.\n<!--second-->'],
]) test(name, () => assert.equal(parseGeneratedReply(reply(header,'',c,tail)).check.valid,false));
for (const [name, h] of [['wrong stage',header.replace('stage: 1','stage: 2')],['wrong beat',combined.replace('1/3','2/3')],['wrong total',header.replace('1/3','1/4')]]) test(name,()=>{
    const parsed = parseGeneratedReply(reply(h));
    assert.equal(parsed.valid,true);
    assert.equal(headerMatches(parsed,state,book),false);
});
test('valid incomplete and overrun remain distinct',()=>{
    const p = parseGeneratedReply(reply(header,'',check.replace('complete: yes','complete: no').replace('overrun: no','overrun: yes')));
    assert.equal(p.check.valid,true); assert.equal(p.check.complete,false); assert.equal(p.check.overrun,true);
});
test('prompt uses one concrete header example and no future scenes',()=>{
    const p = injection(state,book);
    assert.match(p, /Format exactly:\n<nv_state>\nstage: 1\nbeat: 1\/3\n/);
    assert.doesNotMatch(p,/Required header:|stage: ID|beat: X\/Y|SECRET/);
    const ending = {...state,stage:'end'};
    assert.match(injection(ending,book),/stage: end\nbeat: 1\/1/);
    assert.doesNotMatch(injection({...state,mode:'manual'},book),/<nv_check>/);
    assert.doesNotMatch(injection({...state,mode:'external'},book),/<nv_check>/);
});
test('snapshot and choice core regression',()=>{
    const s = createState('test',book); const before = snapshot(s);
    assert.equal(advance(s,book),'step'); assert.equal(advance(s,book),'step'); assert.equal(advance(s,book),'choice');
    assert.equal(choose(s,book,0),'final'); assert.equal(s.stage,'end'); assert.equal(advance(s,book),'end');
    restore(s,before); assert.equal(s.stage,'1'); assert.equal(s.step,1); assert.equal(s.hist.length,0);
});
test('original lorebook: all paths and endings', {skip:!process.env.NV_TEST_LOREBOOK},()=>{
    const data=JSON.parse(readFileSync(process.env.NV_TEST_LOREBOOK,'utf8'));
    const story=collect(Object.values(data.entries).map(e=>({content:e.content,enabled:!e.disable})));
    assert.equal(story.order.length,11); assert.equal(story.warnings.length,0);
    let routes=0; const endings=new Set();
    const walk=s=>{
        const st=stageFor(s,story);
        if(st.ending){routes++; endings.add(st.id); assert.match(injection(s,story),/beat: 1\/1/); advance(s,story); assert.equal(s.done,true);return;}
        while(!s.pending && !s.done){
            const p=injection(s,story);
            assert.ok(p.includes(`stage: ${st.id}\nbeat: ${s.step}/${st.steps.length}`));
            for(const future of st.steps.slice(s.step)) assert.ok(!p.includes(future.scene));
            advance(s,story);
        }
        assert.equal(s.pending,true);
        st.choice.options.forEach((_,i)=>{const copy=structuredClone(s); choose(copy,story,i); walk(copy);});
    };
    walk(createState('original',story)); assert.equal(routes,8); assert.equal(endings.size,5);
});
