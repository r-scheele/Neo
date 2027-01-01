/**
 * Places Neo accepts as the area of a home search without asking. Any other name still works: Neo asks “Is “…” the area?” first.
 * Leave out places whose name is also an everyday word or a common personal name.
 */
const states = `abia, adamawa, akwa ibom, anambra, bauchi, bayelsa, benue, borno, cross river, delta, ebonyi, edo, ekiti, enugu, fct, gombe, imo, jigawa,
kaduna, kano, katsina, kebbi, kogi, kwara, lagos, nasarawa, niger, ogun, ondo, osun, oyo, plateau, rivers, sokoto, taraba, yobe, zamfara, abuja, nigeria`;
const places = `aba, abakaliki, abeokuta, ado ekiti, akure, asaba, awka, bauchi, benin, benin city, birnin kebbi, bonny, calabar, damaturu, dutse, effurun, eket,
enugu, gboko, gombe, gusau, ibadan, ijebu ode, ikot ekpene, ile ilesa, ilorin, iseyin, jalingo, jos, kaduna, kano, katsina, lafia, lokoja, maiduguri, makurdi, minna,
nnewi, nsukka, offa, ogbomoso, okene, onitsha, oshogbo, osogbo, otukpo, owerri, owo, oyo, port harcourt, sagamu, sapele, sokoto, suleja, ughelli, umuahia, uyo, warri, yenagoa, yola, zaria,
abule egba, agbara, agege, ajah, ajao estate, ajegunle, akoka, akowonjo, alagbado, alaba, alapere, alimosho, amuwo odofin, anthony village, apapa, awoyaya, badagry, badore, banana island, bariga, 
dopemu, ebute metta, egbeda, ejigbo, epe, eti osa, fadeyi, festac, festac town, gbagada, gowon estate, ibeju lekki, idimu, iganmu, igando, ijaiye, ijegun, ijesha, ijora, ikate, ikeja, ikorodu, ikosi, ikota, ikotun, ikoyi, ilasamaja, ilupeju, ipaja, isheri, isolo,
iyana ipaja, jakande, jibowu, ketu, lakowe, lekki, magboro, magodo, maryland, mile 2, mile 12, mushin, obalende, obanikoro, ogba, ogombo, ogudu, ojo, ojodu, ojota, ojuelegba, okota, onipanu, oniru, oregun, orile, osapa london, oshodi, sangotedo, satellite town, shomolu, somolu, surulere, tarkwa bay,
victoria garden city, victoria island, vgc, yaba, arepo, ibafo, mowe, sango 
apo, asokoro, bwari, dakwo, dape, dawaki, dutse alhaji, durumi, dei dei, gaduwa, galadimawa, garki, gudu, gudu district, guzape, gwagwa, gwagwalada, gwarinpa, idu, jabi, jahi, jikwoyi, kabusa, kado, kagini, karmo, karsana, karshi, karu, katampe, kaura, keffi, kubwa, kuje, kurudu, life camp, lokogoma, lugbe, mabushi, mararaba, masaka, maitama, mpape, nyanya, nbora, orozo, utako, wuse, wuye, zuba,
tanke, gaa akanbi, tanke oke odo, oke odo, sabo oke, agodi, akobo, apata, bodija, dugbe, eleyele, iwo road, jericho, mokola, moniya, ojoo, oluyole, samonda, sango,
abacha road, agbor, choba, d line, diobu, eleme, eliozu, mile 3, obio akpor, ogbunabali, rumuodara, rumuokoro, rumuola, rumuigbo, rumuokwuta, trans amadi, woji, new haven, trans ekulu, abakpa, emene, gariki,
nasarawa gra, bompai, fagge, sabon gari, barnawa, ungwan rimi, kakuri, rayfield, bukuru, oredo, ugbowo, ikpoba hill, sapele road, ikot ansa`;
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
