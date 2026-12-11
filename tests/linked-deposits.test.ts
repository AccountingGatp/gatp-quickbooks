import assert from "node:assert/strict";
import {test} from "node:test";
import {entityDef,type BuildCtx,type Vals} from "../lib/import/entities";
import {Resolver} from "../lib/import/resolver";
import {DEFAULT_SETTINGS} from "../lib/types";
import {txnTotal} from "../lib/import/duplicates";
const ctx=():BuildCtx=>{
 const r=new Resolver("test",DEFAULT_SETTINGS);
 r.add("Account",{id:"1",name:"Checking",type:"Bank",active:true});
 r.add("Account",{id:"2",name:"Undeposited Funds",type:"Other Current Asset",subType:"UndepositedFunds",active:true});
 r.add("Account",{id:"3",name:"Fees",type:"Expense",active:true});
 r.add("Account",{id:"4",name:"Cash",type:"Bank",active:true});
 r.add("Customer",{id:"10",name:"Example Customer",active:true});
 return {r,settings:DEFAULT_SETTINGS,flip:false,docs:new Map(),usedDepositSources:new Set(),depositSources:new Map([["SalesReceipt|100",{type:"SalesReceipt",id:"100",number:"ORDER-1",amount:310.47,account:"2",customer:"10",currency:"USD",date:"2026-12-01",paymentMethod:"",refNo:"",deposited:false}]])};
};
const def=entityDef("deposits"),row:Vals={date:"2026-12-02",account:"Checking",payee:"Example Customer",amount:"310.47",linkedTxnType:"SalesReceipt",linkedTxnNumber:"ORDER-1",currency:"USD"};
test("link exact sales receipt without line account and prevent re-use",()=>{
 const c=ctx(),b=def.build([row],c);
 assert.equal(b.body.DepositToAccountRef.value,"1");assert.equal(b.body.Line[0].LinkedTxn[0].TxnId,"100");assert.equal(b.body.Line[0].LinkedTxn[0].TxnType,"SalesReceipt");assert.equal(b.body.Line[0].DepositLineDetail,undefined);
 assert.throws(()=>def.build([row],c),/already deposited or used/);
});
test("wrong number, amount, customer, type and non-UF links fail closed",()=>{
 for(const [patch,pattern] of [[{linkedTxnNumber:"WRONG"},/not found/],[{amount:"310.48"},/full existing/],[{payee:"Wrong"},/does not match/],[{linkedTxnType:"Invoice"},/SalesReceipt or Payment/],[{linkedTxnId:"101"},/not found/]] as const)assert.throws(()=>def.build([{...row,...patch}],ctx()),pattern);
 const c=ctx();c.depositSources!.get("SalesReceipt|100")!.account="1";assert.throws(()=>def.build([row],c),/Undeposited Funds/);
});
test("direct deposits require account; cash back uses net amount; create cannot accept QB ID",()=>{
 const direct={date:row.date,account:"Checking",amount:"50",category:"Fees"};
 assert.throws(()=>def.build([{...direct,category:""}],ctx()),/Line Account/);
 assert.throws(()=>def.build([{...direct,category:"Undeposited Funds"}],ctx()),/explicit linked transaction/);
 assert.throws(()=>def.build([{...direct,qboId:"55"}],ctx()),/QB ID/);
 const b=def.build([{...direct,cashBackAccount:"Cash",cashBackAmount:"10"}],ctx());
 assert.equal(b.body.CashBack.Amount,10);assert.equal(txnTotal("Deposit",b.body),40);
 assert.throws(()=>def.build([{...direct,cashBackAmount:"10"}],ctx()),/Cash Back Account/);
});
