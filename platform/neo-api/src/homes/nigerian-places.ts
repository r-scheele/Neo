/**
 * Places Neo accepts as the area of a home search without asking. Any other name still works with “in …”, or beside a home after a yes.
 * Some, such as Ojo, are also surnames. That is safe because a name counts only in a message that says nothing but home details.
 * Leave out everyday words, such as the local governments Song and Bali.
 */
const states = `abia, adamawa, akwa ibom, anambra, bauchi, bayelsa, benue, borno, cross river, delta, ebonyi, edo, ekiti, enugu, fct, gombe, imo, jigawa,
kaduna, kano, katsina, kebbi, kogi, kwara, lagos, nasarawa, niger, ogun, ondo, osun, oyo, plateau, rivers, sokoto, taraba, yobe, zamfara, abuja, nigeria`;
const places = `aba, abakaliki, abeokuta, ado ekiti, akure, asaba, awka, bauchi, benin, benin city, birnin kebbi, bonny, calabar, damaturu, dutse, effurun, eket,
enugu, gboko, gombe, gusau, ibadan, ijebu ode, ikot ekpene, ife, ile ife, ilesa, ilorin, iseyin, jalingo, jos, kaduna, kano, katsina, lafia, lokoja, maiduguri, makurdi, minna,
nnewi, nsukka, offa, ogbomoso, ogbomosho, okene, onitsha, oshogbo, osogbo, otukpo, owerri, owo, oyo, port harcourt, sagamu, sapele, sokoto, suleja, ughelli, umuahia, uyo, warri, yenagoa, yola, zaria,
abule egba, agbara, agege, ajah, ajao estate, ajegunle, akoka, akowonjo, alagbado, alaba, alapere, alimosho, amuwo odofin, anthony village, apapa, awoyaya, badagry, badore, banana island, bariga, 
dopemu, ebute metta, egbeda, ejigbo, epe, eti osa, fadeyi, festac, festac town, gbagada, gowon estate, ibeju lekki, idimu, iganmu, igando, ijaiye, ijegun, ijesha, ijora, ikate, ikeja, ikorodu, ikosi, ikota, ikotun, ikoyi, ilasamaja, ilupeju, ipaja, isheri, isolo,
iyana ipaja, jakande, jibowu, ketu, lakowe, lekki, magboro, magodo, maryland, mile 2, mile 12, mushin, obalende, obanikoro, ogba, ogombo, ogudu, ojo, ojodu, ojota, ojuelegba, okota, onipanu, oniru, oregun, orile, osapa london, oshodi, sangotedo, satellite town, shomolu, somolu, surulere, tarkwa bay,
victoria garden city, victoria island, vgc, yaba, arepo, ibafo, mowe, sango 
apo, asokoro, bwari, dakwo, dape, dawaki, dutse alhaji, durumi, dei dei, gaduwa, galadimawa, garki, gudu, gudu district, guzape, gwagwa, gwagwalada, gwarinpa, idu, jabi, jahi, jikwoyi, kabusa, kado, kagini, karmo, karsana, karshi, karu, katampe, kaura, keffi, kubwa, kuje, kurudu, life camp, lokogoma, lugbe, mabushi, mararaba, masaka, maitama, mpape, nyanya, nbora, orozo, utako, wuse, wuye, zuba,
tanke, gaa akanbi, tanke oke odo, oke odo, sabo oke, agodi, akobo, apata, bodija, dugbe, eleyele, iwo road, jericho, mokola, moniya, ojoo, oluyole, samonda, sango,
abacha road, agbor, choba, d line, diobu, eleme, eliozu, mile 3, obio akpor, ogbunabali, rumuodara, rumuokoro, rumuola, rumuigbo, rumuokwuta, trans amadi, woji, new haven, trans ekulu, abakpa, emene, gariki,
nasarawa gra, bompai, fagge, sabon gari, barnawa, ungwan rimi, kakuri, rayfield, bukuru, oredo, ugbowo, ikpoba hill, sapele road, ikot ansa,
vi, opebi, berger, ojodu berger, chevron, agungi, ologolo, ebute meta, omole, allen, allen avenue, adeniyi jones, alausa, anthony, palmgrove, ilupeju, isolo, ejigbo, ikotun, ijede, igbogbo, agbado, ijoko, sangotedo, abraham adesanya, lafiaji, orchid,
ph, portharcourt, ada george, rumuodomaya, oyigbo, wuse ii, wuse zone 5, area 1, area 11, lokogoma, dakibiyu, gwagwalada, kubwa, lugbe, karimo, sabon lugbe, tunga maje, zhidu,
lafiagi, jebba, omu aran, patigi, kaiama, ikole, ikere, ijero, ado, ikirun, ede, ila orangun, iwo, igboho, saki, shaki, kishi, igbo ora, oke ogun, ondo town, ore, okitipupa, ikare, oka, sango ota, ota, ifo, ilaro, ijebu igbo, ago iwoye, shagamu,
auchi, ekpoma, uromi, agenebode, agbarho, abraka, ozoro, oleh, kwale, ogwashi uku, issele uku, nkpor, ogidi, obosi, ihiala, ekwulobia, orlu, okigwe, oguta, arochukwu, ohafia, bende, afikpo, oron, ikom, ogoja, obudu,
okpoko, idah, ankpa, kabba, anyigba, bida, kontagora, mokwa, new bussa, karu, akwanga, nasarawa, shendam, pankshin, langtang, barkin ladi, vom, zaria city, samaru, kafanchan, daura, funtua, malumfashi, hadejia, kazaure, gumel, azare, misau, ningi,
potiskum, gashua, nguru, biu, bama, mubi, numan, wukari, takum, ibi, argungu, yauri, zuru, tambuwal, wurno, kaura namoda, talata mafara`;
const set = (names: string) => new Set(names.split(/,\s*/).map(name => name.trim()));
const stateNames = set(states), placeNames = new Set([...set(states), ...set(places)]);
const plain = (name: string) => name.toLowerCase().replace(/['’.]/g, "").replace(/[\s-]+/g, " ").trim();

export const isNigerianState = (name: string) => stateNames.has(plain(name).replace(/ state$/, ""));

/** “Ilorin”, “lekki phase 1”, “Ikeja GRA” and “Yaba Lagos”. */
export function isKnownNigerianPlace(name: string): boolean {
  const label = plain(name);
  if (placeNames.has(label)) return true;
  const shorter = label.replace(/ (?:phase )?(?:\d{1,2}|one|two|three)$| (?:gra|extension|layout|estate|town|city|area|axis|state|mainland|island)$/, "");
  if (shorter !== label) return isKnownNigerianPlace(shorter);
  const words = label.split(" ");
  return [1, 2].some(count => words.length > count && stateNames.has(words.slice(-count).join(" ")) && isKnownNigerianPlace(words.slice(0, -count).join(" ")));
}

/** The known place that a longer text starts with. Undefined when the text goes on with another one: “Yaba or Surulere”. */
export function knownPlaceIn(text: string): string | undefined {
  const words = text.trim().split(/\s+/);
  const count = [3, 2, 1].find(end => isKnownNigerianPlace(words.slice(0, end).join(" ").replace(/,$/, "")));
  return count && !/^(?:or|and|&)$/i.test(words[count] ?? "") ? words.slice(0, count).join(" ").replace(/,$/, "") : undefined;
}
