/**
 * Places Neo accepts as the area of a home search without asking. Any other name still works with “in …”, or beside a home after a yes.
 * Some, such as Ojo, are also surnames, so a name on its own counts only as an answer to Neo's question about the home.
 * Leave out everyday words, such as the local governments Song and Bali.
 */
const states = `abia, adamawa, akwa ibom, anambra, bauchi, bayelsa, benue, borno, cross river, delta, ebonyi, edo, ekiti, enugu, fct, gombe, imo, jigawa,
kaduna, kano, katsina, kebbi, kogi, kwara, lagos, nasarawa, niger, ogun, ondo, osun, oyo, plateau, rivers, sokoto, taraba, yobe, zamfara, abuja, nigeria`;
const places = `aba, abakaliki, abeokuta, ado ekiti, akure, asaba, awka, benin, benin city, birnin kebbi, bonny, calabar, damaturu, dutse, effurun, eket,
gboko, gusau, ibadan, ijebu ode, ikot ekpene, ife, ile ife, ilesa, ilorin, iseyin, jalingo, jos, lafia, lokoja, maiduguri, makurdi, minna,
nnewi, nsukka, offa, ogbomoso, ogbomosho, okene, onitsha, oshogbo, osogbo, otukpo, owerri, owo, port harcourt, sagamu, sapele, suleja, ughelli, umuahia, uyo, warri, yenagoa, yola, zaria,
abule egba, agbara, agege, ajah, ajao estate, ajegunle, akoka, akowonjo, alagbado, alaba, alapere, alimosho, amuwo odofin, anthony village, apapa, awoyaya, badagry, badore, banana island, bariga,
dopemu, ebute metta, egbeda, ejigbo, epe, eti osa, fadeyi, festac, festac town, gbagada, gowon estate, ibeju lekki, idimu, iganmu, igando, ijaiye, ijegun, ijesha, ijora, ikate, ikeja, ikorodu, ikosi, ikota, ikotun, ikoyi, ilasamaja, ilupeju, ipaja, isheri, isolo,
iyana ipaja, jakande, jibowu, ketu, lakowe, lekki, magboro, magodo, maryland, mile 2, mile 12, mushin, obalende, obanikoro, ogba, ogombo, ogudu, ojo, ojodu, ojota, ojuelegba, okota, onipanu, oniru, oregun, orile, osapa london, oshodi, sangotedo, satellite town, shomolu, somolu, surulere, tarkwa bay,
victoria garden city, victoria island, vgc, yaba, arepo, ibafo, mowe, sango,
apo, asokoro, bwari, dakwo, dape, dawaki, dutse alhaji, durumi, dei dei, gaduwa, galadimawa, garki, gudu, gudu district, guzape, gwagwa, gwagwalada, gwarinpa, idu, jabi, jahi, jikwoyi, kabusa, kado, kagini, karmo, karsana, karshi, karu, katampe, kaura, keffi, kubwa, kuje, kurudu, life camp, lokogoma, lugbe, mabushi, mararaba, masaka, maitama, mpape, nyanya, nbora, orozo, utako, wuse, wuye, zuba,
tanke, gaa akanbi, tanke oke odo, oke odo, sabo oke, agodi, akobo, apata, bodija, dugbe, eleyele, iwo road, jericho, mokola, moniya, ojoo, oluyole, samonda,
abacha road, agbor, choba, d line, diobu, eleme, eliozu, mile 3, obio akpor, ogbunabali, rumuodara, rumuokoro, rumuola, rumuigbo, rumuokwuta, trans amadi, woji, new haven, trans ekulu, abakpa, emene, gariki,
nasarawa gra, bompai, fagge, sabon gari, barnawa, ungwan rimi, kakuri, rayfield, bukuru, oredo, ugbowo, ikpoba hill, sapele road, ikot ansa,
vi, opebi, berger, ojodu berger, chevron, agungi, ologolo, ebute meta, omole, allen, allen avenue, adeniyi jones, alausa, palmgrove, ijede, igbogbo, agbado, ijoko, abraham adesanya, lafiaji, orchid,
ph, portharcourt, ada george, rumuodomaya, oyigbo, wuse ii, wuse zone 5, area 1, area 11, dakibiyu, karimo, sabon lugbe, tunga maje, zhidu,
lafiagi, jebba, omu aran, patigi, kaiama, ikole, ikere, ijero, ado, ikirun, ede, ila orangun, iwo, igboho, saki, shaki, kishi, igbo ora, oke ogun, ondo town, ore, okitipupa, ikare, oka, sango ota, ota, ifo, ilaro, ijebu igbo, ago iwoye, shagamu,
auchi, ekpoma, uromi, agenebode, agbarho, abraka, ozoro, oleh, kwale, ogwashi uku, issele uku, nkpor, ogidi, obosi, ihiala, ekwulobia, orlu, okigwe, oguta, arochukwu, ohafia, bende, afikpo, oron, ikom, ogoja, obudu,
okpoko, idah, ankpa, kabba, anyigba, bida, kontagora, mokwa, new bussa, akwanga, shendam, pankshin, langtang, barkin ladi, vom, zaria city, samaru, kafanchan, daura, funtua, malumfashi, hadejia, kazaure, gumel, azare, misau, ningi,
potiskum, gashua, nguru, biu, bama, mubi, numan, wukari, takum, ibi, argungu, yauri, zuru, tambuwal, wurno, kaura namoda, talata mafara`;
const set = (names: string) => new Set(names.split(/,\s*/).map(name => name.trim()));
const placeNames = new Set([...set(states), ...set(places)]);
const plain = (name: string) => name.toLowerCase().replace(/['’.]/g, "").replace(/[\s-]+/g, " ").trim();

/** “Ilorin”, “lekki phase 1”, “Ikeja GRA”, “Yaba Lagos” and “Lagos Ikorodu”. */
export function isKnownNigerianPlace(name: string): boolean {
  const label = plain(name);
  if (placeNames.has(label)) return true;
  const shorter = label.replace(/ (?:phase |zone )?(?:\d{1,2}|one|two|three)$| (?:gra|extension|layout|estate|town|city|area|axis|state|mainland|island)$/, "");
  if (shorter !== label) return isKnownNigerianPlace(shorter);
  const words = label.split(" ");
  return words.length <= 5 && words.some((_, at) => at > 0 && isKnownNigerianPlace(words.slice(0, at).join(" ")) && isKnownNigerianPlace(words.slice(at).join(" ")));
}

/** “wuse zone 4” and “Ilorin South” start with a known place. “Yaba or Surulere” is a choice between two. */
export function startsWithKnownPlace(text: string): boolean {
  const words = text.replace(/,/g, "").trim().split(/\s+/);
  return !words.some(word => /^(?:or|and|&)$/i.test(word)) && [1, 2, 3].some(count => isKnownNigerianPlace(words.slice(0, count).join(" ")));
}
