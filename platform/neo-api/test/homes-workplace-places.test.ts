import assert from "node:assert/strict";
import test from "node:test";
import { createHomesWorkplacePlaceSearch } from "../src/homes/homes-workplace-places";
import { distanceMoverFixture } from "./homes-distance-mover-fixture";

test("private destination lookup keeps the default query inside tenant records and refuses public geocoders",async()=>{
  const f=await distanceMoverFixture();
  try {
    assert.throws(()=>createHomesWorkplacePlaceSearch({endpoint:"https://nominatim.openstreetmap.org/search",attribution:"OSM"}),/private geocoder/);
    assert.throws(()=>createHomesWorkplacePlaceSearch({endpoint:"http://unapproved.example/search",attribution:"fixture"}),/private geocoder/);
    const find=createHomesWorkplacePlaceSearch({fetchImpl:async()=>{throw new Error("Default lookup must not call any provider.");}});
    const places=await find(f.db,f.seeker,"Jabi");assert.equal(places.length,2);assert.ok(places.every((place)=>place.label.includes("Jabi")));
    assert.notEqual(places[0].point.latitude,9.0676,"public inventory is already approximate");
    assert.equal((await find(f.db,{...f.seeker,tenantId:"another-tenant"},"Jabi")).length,0);
    const history=await f.db.queryOne<{count:string}>("SELECT COUNT(*) AS count FROM homes_workplace_changes");assert.equal(Number(history?.count),0);
  }finally{await f.db.close();}
});

test("a configured private provider validates coordinates, uses a bounded Nigeria lookup and stores no query",async()=>{
  const f=await distanceMoverFixture();
  try {
    let requested:URL|undefined;
    const find=createHomesWorkplacePlaceSearch({endpoint:"https://private-geocoder.example/search",attribution:"Private location fixture",fetchImpl:async(input,init)=>{
      requested=new URL(String(input));assert.ok(init?.signal);assert.equal(init?.redirect,"error");return Response.json({features:[
        {geometry:{type:"Point",coordinates:[7.421,9.0676]},properties:{place_id:"fictional-fmc",display_name:"FMC, Jabi, Abuja"}},
        {geometry:{type:"Point",coordinates:[500,500]},properties:{display_name:"Invalid"}}]});
    }});
    const result=await find(f.db,f.seeker,"FMC Jabi");assert.equal(result.length,1);assert.deepEqual(result[0].point,{latitude:9.0676,longitude:7.421});
    assert.equal(requested?.searchParams.get("q"),"FMC Jabi");assert.equal(requested?.searchParams.get("countrycodes"),"ng");
    const history=await f.db.queryOne<{count:string}>("SELECT COUNT(*) AS count FROM homes_workplaces");assert.equal(Number(history?.count),0);
  }finally{await f.db.close();}
});
