#!/usr/bin/env node
// 예약 흐름 QA: 실제 Worker 라우트 + 매 실행 초기화되는 로컬 D1.
// 운영 URL, 실제 계정, 외부 서비스 키를 받지 않는다.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as miniflare from 'miniflare';
const dir = fileURLToPath(new URL('../', import.meta.url));
const bundle = await build({ entryPoints: [dir+'src/index.ts'], bundle: true, write: false,
  format: 'esm', platform: 'neutral', external: ['cloudflare:*'] });
const options = { name: 'booking-qa', modules: true, script: bundle.outputFiles[0].text,
  compatibilityDate: '2026-05-20', d1Databases: ['DB'], r2Buckets: ['DIARY_PHOTOS'],
  durableObjects: { USER_REALTIME: { className: 'UserRealtime', useSQLite: true } },
  bindings: { APP_NAME: 'Booking QA (local)' } };
const mf = new miniflare.Miniflare(miniflare.convertV4MiniflareOptions ? miniflare.convertV4MiniflareOptions(options) : options);
const token = new Map();
const results = [];
let db;
async function api(method, path, account, body) {
  const headers = {};
  if (account) { assert.ok(token.has(account), 'unknown fixture account'); headers.Authorization = 'Bearer '+token.get(account); }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await mf.dispatchFetch('http://localhost/api'+path, { method, headers, body:body===undefined ? undefined : JSON.stringify(body) });
  return {status:r.status, json:await r.json()};
}
function status(r, expected) { assert.equal(r.status,expected,'HTTP 응답 코드'); return r.json; }
function ids(r) { return status(r,200).map(x=>x.reservation_id).sort((a,b)=>a-b); }
const body = (store, pet, days=['2099-02-01','2099-02-02']) =>
  ({store_id:store, pet_id:pet, start_date:days[0], end_date:days[1]});
async function book(who, store, pet) {
  const data=status(await api('POST','/reservations',who,body(store,pet)),201);
  assert.ok(Number.isInteger(data.reservation_id) && data.reservation_id>0);
  assert.ok(Number.isInteger(data.room_id) && data.room_id>0);
  return data;
}
async function run(id, label, fn, prerequisite) {
  if (prerequisite && !results.some(x=>x.id===prerequisite && x.verdict==='PASS')) {
    results.push({id,verdict:'BLOCKED'});
    console.log(id+' BLOCKED '+label+' | 선행 '+prerequisite); return;
  }
  try { const actual=await fn(); results.push({id,verdict:'PASS'}); console.log(id+' PASS '+label+' | '+actual); }
  catch (e) { results.push({id,verdict:'FAIL'}); console.error(id+' FAIL '+label+' | '+e.message); }
}
try {
  db=await mf.getD1Database('DB');
  const files=(await readdir(dir+'migrations')).filter(p=>p.endsWith('.sql')).sort();
  for (const file of files)
    await db.exec((await readFile(dir+'migrations/'+file,'utf8')).replace(/--[^\n]*/g,'').replace(/\n/g,' '));
  await db.exec(`INSERT INTO users(user_id,kakao_id,nickname,is_owner) VALUES
    (801,'qa-a','A',0),(802,'qa-b','B',0),(811,'qa-x','X',1),(812,'qa-y','Y',1);
    INSERT INTO stores(store_id,name,store_key,owner_id,partner_status) VALUES
    (821,'QA X','qa-store-x',811,'ACTIVE'),(822,'QA Y','qa-store-y',812,'ACTIVE');
    INSERT INTO pets(pet_id,user_id,name) VALUES(831,801,'QA A'),(832,802,'QA B');`.replace(/\n/g,' '));
  for(const account of [801,802,811,812]) {
    const key=randomUUID(); token.set(account,key);
    await db.prepare("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES(?,?,datetime('now','+1 day'))")
      .bind(createHash('sha256').update(key).digest('hex'),account).run();
  }
  let ax1, ax2, ay, bx;
  await run('TC-01','예약 접수와 채팅방 재사용',async()=>{
    ax1=await book(801,821,831); ax2=await book(801,821,831);
    assert.notEqual(ax1.reservation_id,ax2.reservation_id);
    assert.equal(ax1.room_id,ax2.room_id);
    return '201/201, 예약 ID 2개 / 동일 채팅방 1개';
  });
  await run('TC-02','보호자·가게 조합별 예약 범위',async()=>{
    ay=await book(801,822,831); bx=await book(802,821,832);
    assert.equal(new Set([ax1.room_id,ay.room_id,bx.room_id]).size,3);
    assert.deepEqual(ids(await api('GET','/users/801/reservations',801)),[ax1.reservation_id,ax2.reservation_id,ay.reservation_id]);
    assert.deepEqual(ids(await api('GET','/users/802/reservations',802)),[bx.reservation_id]);
    return 'A의 예약 3건, B의 예약 1건, 조합별 채팅방 3개';
  },'TC-01');
  await run('TC-03','담당 가게의 요청 목록',async()=>{
    assert.deepEqual(ids(await api('GET','/owners/811/reservations/pending',811)),[ax1.reservation_id,ax2.reservation_id,bx.reservation_id]);
    assert.deepEqual(ids(await api('GET','/owners/812/reservations/pending',812)),[ay.reservation_id]);
    return 'X는 X 요청 3건, Y는 Y 요청 1건';
  },'TC-02');
  await run('TC-04','미로그인 내역 조회 응답',async()=>{
    status(await api('GET','/users/801/reservations'),401);
    return '401, 로그인 없이 예약 목록 안 열림';
  });
  await run('TC-05','보호자와 점주의 예약 화면 경계',async()=>{
    const r=await api('GET','/owners/801/reservations/pending',801);
    status(r,403); assert.ok(!Array.isArray(r.json));
    return '403, 보호자 계정에 점주 목록을 내려주지 않음';
  });
  await run('TC-06','담당 점주 확정 후 세 화면 일치',async()=>{
    status(await api('PATCH','/reservations/'+ax1.reservation_id+'/confirm',811),200);
    assert.deepEqual(ids(await api('GET','/owners/811/reservations/confirmed',811)),[ax1.reservation_id]);
    assert.deepEqual(ids(await api('GET','/owners/811/reservations/pending',811)),[ax2.reservation_id,bx.reservation_id]);
    const mine=status(await api('GET','/users/801/reservations',801),200);
    assert.equal(mine.find(x=>x.reservation_id===ax1.reservation_id).status,'CONFIRMED');
    return '200, 요청 목록에서 제거·확정 목록에 추가·보호자 내역 CONFIRMED';
  },'TC-02');
  await run('TC-07','보호자 취소 후 취소 상태 유지',async()=>{
    const r=await book(802,822,832);
    status(await api('PATCH','/reservations/'+r.reservation_id+'/cancel',802),200);
    const mine=status(await api('GET','/users/802/reservations',802),200);
    assert.equal(mine.find(x=>x.reservation_id===r.reservation_id).status,'CANCELED');
    const {count}=await db.prepare("SELECT COUNT(*) AS count FROM chat_messages WHERE reservation_id=? AND event_type='reservation_canceled'").bind(r.reservation_id).first();
    assert.equal(count,0);
    return '200, CANCELED 행 조회 가능, 고객 본인 취소 안내 0건';
  });
  await run('TC-08','종료일 누락은 저장 없이 거절',async()=>{
    const count=()=>db.prepare('SELECT COUNT(*) AS count FROM reservations').first().then(r=>r.count);
    const before=await count();
    status(await api('POST','/reservations',801,body(821,831,['2099-02-01'])),400);
    assert.equal(await count(),before);
    return '400, 예약 행 수 변화 없음';
  });
  console.log('SUMMARY '+['PASS','FAIL','BLOCKED'].map(k=>k+'='+results.filter(x=>x.verdict===k).length).join(' '));
  if (results.some(x=>x.verdict!=='PASS')) process.exitCode=1;
} catch (e) {
  console.error('ENV BLOCKED | QA 실행 환경을 초기화하지 못함:',e.message);
  process.exitCode=1;
} finally { await mf.dispose(); }

