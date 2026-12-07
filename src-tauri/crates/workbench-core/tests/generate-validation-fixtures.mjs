// Regenerate with: node --import tsx src-tauri/crates/workbench-core/tests/generate-validation-fixtures.mjs
// Uses only validators, never a database or application data directories.
import { writeFileSync } from 'node:fs';
import { projectSchema,supplierSchema,contractSchema,paymentSchema,transactionSchema,transactionQuerySchema,ledgerQuerySchema,contractQuerySchema,supplierQuerySchema,dashboardQuerySchema,emptyQuerySchema,pathIdSchema } from '../../../../server/src/validation.ts';
import { materialPriceInputSchema,materialPriceQuerySchema } from '../../../../server/src/material-prices.ts';
const fixtures=[];
function add(schema,method,path,body,input=body){const result=schema.safeParse(input);if(result.success)throw new Error(`fixture unexpectedly valid: ${path}`);fixtures.push({method,path,...(body===undefined?{}:{body}),expected:{error:'请求参数无效',details:result.error.issues.map(issue=>({path:issue.path.join('.'),message:issue.message}))}});}
const tx={date:'2026-12-02',type:'expense',amount:1,category:'其他',project_id:1};
for(const amount of [0,-1,1.5,'100',9000000000001,9007199254740992,-9007199254740992,1e40,-1e40,null]) add(transactionSchema,'POST','/transactions',{...tx,amount});
for(const date of ['0000-01-01','2026-02-30','2026-2-01',' 2026-12-02 '])add(transactionSchema,'POST','/transactions',{...tx,date});
for(const value of [true,[],null,'expensex'])add(transactionSchema,'POST','/transactions',{...tx,type:value});
for(const voucher_url of ['../a.png',42])add(transactionSchema,'POST','/transactions',{...tx,voucher_url});
for(const body of [{name:''},{name:'x'.repeat(121)},{name:1},{name:'好项目',extra:1},null,[],undefined])add(projectSchema,'POST','/projects',body);
for(const body of [{name:'材料商',is_favorite:true},{name:'材料商',is_favorite:2},{name:'材料商',category:'x'.repeat(501)}])add(supplierSchema,'POST','/suppliers',body);
const contract={number:'C1',name:'合同',type:'procurement',counterparty:'材料商',amount:1,sign_date:'2026-12-02',start_date:'2026-12-02',end_date:'2026-12-02',project_id:1};
add(contractSchema,'POST','/contracts',{...contract,end_date:'2026-12-01'});
add(paymentSchema,'PUT','/payments/1',{name:'节点',direction:'payable',amount:0,planned_date:'2026-12-02'});
const quote={supplier_id:1,material_name:'钢材',unit:'吨',unit_price:1,quote_date:'2026-12-02'};
for(const body of [{...quote,supplier_id:0},{...quote,material_name:' '},{...quote,quote_date:'2026-02-30'},{...quote,tax_status:'bad'},{...quote,notes:null}])add(materialPriceInputSchema,'POST','/material-prices',body);
for(const [schema,base,queries] of [
  [transactionQuerySchema,'/transactions',['page=0','page=01','page=9007199254740992','page_size=101','page=1&page=2','month=2026-13','category=bad','type=bad','supplier_id=1%20OR%201=1','extra=1']],
  [ledgerQuerySchema,'/projects/1/ledger',['month=0000-01','page=0','type=expense']],
  [contractQuerySchema,'/contracts',['status=paused','q='+ 'x'.repeat(201)]],
  [supplierQuerySchema,'/suppliers',['category=%20','favorite=2']],
  [dashboardQuerySchema,'/dashboard',['today=2026-02-30']],
  [emptyQuerySchema,'/health',['extra=1']],
  [materialPriceQuerySchema,'/material-prices',['supplier_id=0','category=','date_from=2026-02-30','date_from=2026-12-03&date_to=2026-12-02','price_min=-1','price_max=9000000000001','price_min=2&price_max=1','latest=true','sort=cheapest','limit=0','limit=201','offset=-1','q='+ 'x'.repeat(201),'extra=1']],
])for(const query of queries){const input={};for(const [key,value]of new URLSearchParams(query)){input[key]=key in input?[].concat(input[key],value):value;}add(schema,'GET',`${base}?${query}`,undefined,input);}
for(const id of ['0','01','9007199254740992'])add(pathIdSchema,'DELETE',`/projects/${id}`,undefined,id);
writeFileSync(new URL('./validation-fixtures.json',import.meta.url),JSON.stringify(fixtures,null,2)+'\n');
console.log(`Generated ${fixtures.length} validator compatibility cases.`);
