import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register } from "../src/domain/accounts";
import { accrue } from "../src/domain/money";
import { createMarketLot, marketGross, moderateMarketLot, applyToMarketLot, approveMarketApplication, deliverMarketOrder, listMarketLots, closeMarketLot } from "../src/domain/market";
import { DEFAULT_SETTINGS } from "../src/settings";
const caps={capMonth:10000,capDay:10000,capSeason:100000};
// price=100 — сумма исполнителя; заказчику списывается gross (106 при 5%).
const GROSS=marketGross(100,5);
async function setup(){const sql=makeSql();await ensureSystemAccounts(sql,T0);const a=await register(sql,DEFAULT_SETTINGS,seededRand(1),{tgId:1,nick:"buyer",tgUsername:null},T0);const b=await register(sql,DEFAULT_SETTINGS,seededRand(2),{tgId:2,nick:"seller",tgUsername:null},T0);await accrue(sql,caps,{toId:a.id,amount:GROSS,kind:"accrual",reason:"seed",ref:null,actorId:null,opId:"seed"},T0);return{sql,a,b};}
/** Опубликованный лот с удержанным заказом через полный путь заявок. */
async function openOrder(proofRequired:boolean){const{sql,a,b}=await setup();const lot=await createMarketLot(sql,{authorId:a.id,title:"Задание",description:"Описание",price:100,proofRequired,ts:T0});await moderateMarketLot(sql,{lotId:lot.id,moderatorId:a.id,approve:true,reason:null,ts:T0+1});const app=await applyToMarketLot(sql,{lotId:lot.id,applicantId:b.id,ts:T0+2});if(!app.ok)throw new Error(app.reason);const order=await approveMarketApplication(sql,{applicationId:app.applicationId,authorId:a.id,feePercent:5,ts:T0+3});if(!order.ok)throw new Error(order.reason);return{sql,a,b,lotId:lot.id,orderId:order.orderId};}
const orderStatus=async(sql:ReturnType<typeof makeSql>,orderId:number)=>(await sql.all("SELECT status FROM market_orders WHERE id=?",orderId))[0] as {status:string};
describe("доказательство доставки",()=>{
it("лот с proof_required=1: текст отклоняется, заказ остаётся held; фото принимается",async()=>{
const{sql,b,orderId}=await openOrder(true);
const denied=await deliverMarketOrder(sql,{orderId,sellerId:b.id,proofFileId:null,ts:T0+4});
expect(denied).toEqual({ok:false,reason:"Для этого задания нужно фото или видео доказательства"});
expect(await orderStatus(sql,orderId)).toEqual({status:"held"});
expect(await deliverMarketOrder(sql,{orderId,sellerId:b.id,proofFileId:"photo-id",ts:T0+5})).toEqual({ok:true});
expect(await orderStatus(sql,orderId)).toEqual({status:"delivered"});
});
it("лот с proof_required=0: доставка текстом проходит",async()=>{
const{sql,b,orderId}=await openOrder(false);
expect(await deliverMarketOrder(sql,{orderId,sellerId:b.id,proofFileId:null,ts:T0+4})).toEqual({ok:true});
expect(await orderStatus(sql,orderId)).toEqual({status:"delivered"});
});
});
describe("снятие лота модератором",()=>{
it("закрывает опубликованный лот без заказов и пишет аудит",async()=>{
const{sql,a}=await setup();
const lot=await createMarketLot(sql,{authorId:a.id,title:"Задание",description:"Описание",price:100,proofRequired:false,ts:T0});
await moderateMarketLot(sql,{lotId:lot.id,moderatorId:a.id,approve:true,reason:null,ts:T0+1});
expect((await listMarketLots(sql)).map((l)=>l.id)).toContain(lot.id);
expect(await closeMarketLot(sql,{lotId:lot.id,moderatorId:a.id,ts:T0+2})).toEqual({ok:true});
expect((await sql.all("SELECT status FROM market_lots WHERE id=?",lot.id))[0]).toEqual({status:"closed"});
expect((await listMarketLots(sql)).map((l)=>l.id)).not.toContain(lot.id);
expect((await sql.all("SELECT actor_id,target_id FROM audit_log WHERE action='market_lot_close'"))[0]).toEqual({actor_id:a.id,target_id:lot.id});
});
it("не снимает лот с активным заказом (held)",async()=>{
const{sql,a,lotId}=await setup2();
const r=await closeMarketLot(sql,{lotId,moderatorId:a.id,ts:T0+4});
expect(r.ok).toBe(false);
if(!r.ok)expect(r.reason).toContain("идёт заказ");
expect((await sql.all("SELECT status FROM market_lots WHERE id=?",lotId))[0]).toEqual({status:"open"});
});
it("повторное снятие отклоняется",async()=>{
const{sql,a}=await setup();
const lot=await createMarketLot(sql,{authorId:a.id,title:"Задание",description:"Описание",price:100,proofRequired:false,ts:T0});
await moderateMarketLot(sql,{lotId:lot.id,moderatorId:a.id,approve:true,reason:null,ts:T0+1});
expect(await closeMarketLot(sql,{lotId:lot.id,moderatorId:a.id,ts:T0+2})).toEqual({ok:true});
expect(await closeMarketLot(sql,{lotId:lot.id,moderatorId:a.id,ts:T0+3})).toEqual({ok:false,reason:"Объявление не найдено или уже снято"});
});
it("неодобренный (pending) лот снять нельзя",async()=>{
const{sql,a}=await setup();
const lot=await createMarketLot(sql,{authorId:a.id,title:"Задание",description:"Описание",price:100,proofRequired:false,ts:T0});
expect(await closeMarketLot(sql,{lotId:lot.id,moderatorId:a.id,ts:T0+1})).toEqual({ok:false,reason:"Объявление не найдено или уже снято"});
expect((await sql.all("SELECT status FROM market_lots WHERE id=?",lot.id))[0]).toEqual({status:"closed"});
});
});
/**
 * Лот остаётся 'open' только если заказ не проходил через approveMarketApplication
 * (тот закрывает лот) — состояние гонки. Прямая вставка held-заказа возможна
 * только при одобренной заявке (триггер 0007, F-034), поэтому сначала одобряем
 * заявку, затем вставляем заказ, минуя закрытие лота.
 */
async function setup2(){const{sql,a,b}=await setup();const lot=await createMarketLot(sql,{authorId:a.id,title:"Задание",description:"Описание",price:100,proofRequired:false,ts:T0});await moderateMarketLot(sql,{lotId:lot.id,moderatorId:a.id,approve:true,reason:null,ts:T0+1});const app=await applyToMarketLot(sql,{lotId:lot.id,applicantId:b.id,ts:T0+2});if(!app.ok)throw new Error(app.reason);await sql.run("UPDATE market_applications SET status='approved' WHERE id=?",app.applicationId);await sql.run("INSERT INTO market_orders(lot_id,buyer_id,seller_id,amount,fee,status,created_at,updated_at) VALUES(?,?,?,?,0,'held',?,?)",lot.id,a.id,b.id,100,T0+2,T0+2);return{sql,a,b,lotId:lot.id};}
