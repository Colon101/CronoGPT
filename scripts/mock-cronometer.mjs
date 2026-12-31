// A stand-in for cronometer.com that speaks the same day-read and save requests
// as the live app. No request ever leaves the machine.
const TYPES = "com.cronometer.shared.entries";
const USER = "4242";
const MEALS = ["Breakfast", "Lunch", "Dinner", "Snacks", "Supplements"];

export const FOODS = [
  { name: "Test Spread, Classic", source: "CRDB", foodId: 501, measureId: 601 },
  { name: "Banana, Raw", source: "NCCDB", foodId: 502, measureId: 602 },
];

export function dayInfoResponse(date, servings, userId = USER) {
  const [y, m, d] = date.split("-").map(Number);
  const strings = [`${TYPES}.models.DayInfo/1`, `${TYPES}.models.Day/2`, "java.util.ArrayList/3", ...(servings.length ? [`${TYPES}.models.Serving/4`] : [])];
  const forward = [1, 2, d, m, y, 3, servings.length];
  for (const s of servings) {
    forward.push(4, 2, d, m, y, 1, 1, 0, ((MEALS.indexOf(s.meal) + 1) << 16) | 1, 0, Number(userId), s.grams, s.foodId, s.id, s.measureId);
  }
  return `//OK${JSON.stringify([...forward.reverse(), strings, 0, 7])}`;
}

/**
 * faults: staleFirstPage (that page's idea of today), dropWrite, wrongDate, wrongMeal, wrongGrams, doubleWrite, unreadableDay
 * delays (ms): document, rpc, search, names (rows drawn after the day answer,
 * overwriting whatever date is then on screen, like the live app)
 */
export async function mountMockCronometer(page, { today, entries = {}, delays = {}, faults = {}, email = "" }) {
  const wait = { document: 0, rpc: 0, search: 0, names: 0, ...delays };
  const state = { searches: [], days: structuredClone(entries), writes: [], writesSent: 0, documents: 0, faults, userId: USER, nextId: 1, nameDelay: wait.names };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await page.route("https://cronometer.com/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/") {
      state.documents += 1;
      await pause(wait.document);
      return route.fulfill({ contentType: "text/html", body: html(faults.staleFirstPage && state.documents === 1 ? faults.staleFirstPage : today, state, email) });
    }
    if (url.pathname === "/food-search/string") {
      state.searches.push(`${url.searchParams.get("selectedTab")}:${url.searchParams.get("query")}`);
      await pause(wait.search);
      const query = (url.searchParams.get("query") ?? "").toLowerCase();
      const found = FOODS.filter((food) => query && food.name.toLowerCase().includes(query.split(" ")[0]));
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(found) });
    }
    const body = request.postData() ?? "";
    await pause(wait.rpc);
    if (body.includes("|getDayInfo|")) {
      const [d, m, y] = body.split("|").slice(-5, -2).map(Number);
      const date = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const response = dayInfoResponse(date, state.days[date] ?? [], state.userId);
      return route.fulfill({ body: state.faults.unreadableDay ? response.replace("DayInfo/1", "RenamedDay/9") : response });
    }
    if (body.includes("|updateDiary|")) {
      state.writesSent += 1;
      const f = body.split("|").slice(-17, -1);
      const date = `${f[4]}-${f[3].padStart(2, "0")}-${f[2].padStart(2, "0")}`;
      const serving = { id: `srv${state.nextId++}`, meal: MEALS[(Number(f[8]) >> 16) - 1], grams: Number(f[11]), foodId: Number(f[12]), measureId: Number(f[14]) };
      state.writes.push({ date, ...serving });
      if (!state.faults.dropWrite) {
        (state.days[date] ??= []).push(serving);
        if (state.faults.doubleWrite) state.days[date].push({ ...serving, id: `${serving.id}b` });
      }
      return route.fulfill({ body: '//OK[[],0,7]' });
    }
    return route.fulfill({ status: 404, body: "" });
  });
  return state;
}

function html(today, state, email) {
  return `<!doctype html><style>button,tr,input{min-height:20px;min-width:30px}td{min-width:20px;height:18px}</style>
  <nav>Dashboard Diary Trends Foods ${email}</nav>
  <button class="diary-date-previous">&lt;</button><button class="diary-date-btn"></button><button class="diary-date-next">&gt;</button>
  <button id="food">FOOD</button><div id="rows"></div><div id="dialogs"></div>
  <script>
  const today=${JSON.stringify(today)}, nameDelay=${Number(state.nameDelay)}, foods=${JSON.stringify(FOODS)}, meals=${JSON.stringify(MEALS)}, faults=${JSON.stringify(state.faults)}, user=${JSON.stringify(state.userId)};
  const T=${JSON.stringify(TYPES)}; let date=today, servings=[], picked;
  const $=(s,r=document)=>r.querySelector(s);
  const shift=(v,n)=>{const d=new Date(v+"T00:00:00Z");d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10)};
  const label=()=>date===today?"Today":new Date(date+"T00:00:00Z").toLocaleDateString("en-US",{month:"short",day:"numeric",timeZone:"UTC"});
  const rpc=(strings,payload)=>fetch("/cronometer/app",{method:"POST",body:[7,0,strings.length,...strings,...payload,""].join("|")}).then(r=>r.text());
  const base=m=>["https://cronometer.com/cronometer/","HASH","com.cronometer.shared.rpc.CronometerService",m];
  function render(){ $(".diary-date-btn").textContent=label();
    $("#rows").innerHTML=servings===null?"":meals.map(m=>'<table><tbody><tr><td class="diary-group-title">'+m+'</td></tr>'+servings.filter(s=>s.meal===m).map(s=>'<tr><td></td><td>'+foods.find(f=>f.foodId===s.foodId).name+'</td><td>'+s.grams+'</td><td>g</td><td>10</td><td>kcal</td></tr>').join("")+'</tbody></table>').join(""); }
  async function load(){ servings=null; render(); const [y,m,d]=date.split("-").map(Number), at=date;
    const body=await rpc([...base("getDayInfo"),"java.lang.String/1",T+".models.Day/2","I","NONCE"],[1,2,3,4,3,5,6,7,8,6,d,m,y,user]);
    await new Promise(r=>setTimeout(r,nameDelay)); const s=JSON.parse(body.slice(4)), f=s.slice(0,-3).reverse(); servings=[];
    for(let i=7;i<f.length;i+=15) servings.push({meal:meals[(f[i+8]>>16)-1],grams:f[i+11],foodId:f[i+12]}); render(); }
  $(".diary-date-previous").onclick=()=>{date=shift(date,-1);load()}; $(".diary-date-next").onclick=()=>{date=shift(date,1);load()};
  addEventListener("keydown",e=>{if(e.key==="Escape")$("#dialogs").innerHTML=""});
  $("#food").onclick=()=>{ $("#dialogs").innerHTML='<div class="pretty-dialog" role="dialog"><div>Add Food to Diary</div><input class="search" placeholder="Search all foods"><button id="go">SEARCH</button><button class="tab">All</button><button class="tab">Custom</button><button class="tab">Favorites</button><div class="results-container"></div><div id="edit"></div></div>';
    let tab="ALL"; const search=async()=>{const q=$(".search").value; const list=await (await fetch("/food-search/string?query="+encodeURIComponent(q)+"&selectedTab="+tab)).json();
      $(".results-container").innerHTML='<table class="crono-table"><tr class="table-header"><td>Description</td><td>Source</td></tr>'+list.map(f=>'<tr data-id="'+f.foodId+'"><td><div class="gwt-HTML">'+f.name+'</div></td>\\n<td class="source">'+f.source+'</td></tr>').join("")+'</table>';
      document.querySelectorAll("[data-id]").forEach(r=>r.onclick=()=>pick(foods.find(f=>f.foodId==r.dataset.id))); };
    $("#go").onclick=search;
    document.querySelectorAll(".tab").forEach(t=>t.onclick=()=>{tab=t.textContent.toUpperCase();search()}); search(); };
  function pick(food){ picked=food; $("#edit").innerHTML='<div class="food-search-name">'+food.name+'</div><input class="text-box" value="100"><button class="dropdown-toggle">g</button><button class="dropdown-toggle" id="meal">Supplements</button><div id="menu"></div><button id="add">ADD TO DIARY</button>';
    $("#meal").onclick=()=>{$("#menu").innerHTML=meals.map(m=>'<div class="dropdown-item">'+m+'</div>').join("");document.querySelectorAll(".dropdown-item").forEach(o=>o.onclick=()=>{$("#meal").textContent=o.textContent;$("#menu").innerHTML=""})};
    $("#add").onclick=async()=>{ const [y,m,d]=(faults.wrongDate?shift(date,-1):date).split("-").map(Number), grams=faults.wrongGrams?100:Number($(".text-box").value), meal=faults.wrongMeal?"Supplements":$("#meal").textContent;
      $("#dialogs").innerHTML=""; servings.push({meal,grams,foodId:picked.foodId}); render();
      await rpc([...base("updateDiary"),"java.lang.String/1","I","java.util.List","NONCE","java.util.Collections$SingletonList/2",T+".changes.AddEntryChange/3",T+".models.Serving/4",T+".models.Day/2"],[1,2,3,4,3,5,6,7,8,user,9,10,1,1,11,12,d,m,y,1,1,0,((meals.indexOf(meal)+1)<<16)|1,0,0,grams,picked.foodId,"A",picked.measureId,0]).catch(()=>{}); }; }
  load();
  </script>`;
}
