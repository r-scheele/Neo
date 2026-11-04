import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectionWATTimestamp, inspectionWATDate } from '../src/features/homes/inspection-trust/time.ts';

test('Nigerian visit times retain their date and one-hour UTC offset',()=>{
 assert.equal(inspectionWATTimestamp('04/11/2026','15:30'),'2026-11-04T14:30:00.000Z');
 assert.equal(inspectionWATDate(inspectionWATTimestamp('04/11/2026')),'04/11/2026');
 assert.equal(inspectionWATTimestamp('29/02/2028','00:00'),'2028-02-28T23:00:00.000Z');
 for(const [day,time] of [['29/02/2027','12:00'],['31/11/2026','12:00'],['04/11/2026','24:00'],['04/11/2026','10:61']])assert.throws(()=>inspectionWATTimestamp(day,time));
});
