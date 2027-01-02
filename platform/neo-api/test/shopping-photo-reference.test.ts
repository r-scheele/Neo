import assert from "node:assert/strict";
import test from "node:test";

import { photoPermission, readPhotoWords, USE_PHOTO, LEAVE_PHOTO_OUT } from "../../../whatsapp/neo-commerce/src/photo-permission";
import { asksAboutPhoto, recentPhoto } from "../../../whatsapp/neo-commerce/src/shopping-photo-reference";

const NOW = "2027-01-01T06:00:00.000Z";
const scope = { userId: "ada", tenantId: "neo", routeId: "commerce-primary" };
const pending = { mediaId: "media-1", ...scope, expiresAt: Date.parse(NOW) + 60_000 };
const text = (body: string, change = {}) => ({ messageType: "text" as const, body, ...change });
const referencedPhoto = (event: Parameters<typeof asksAboutPhoto>[0], photo: typeof pending | undefined, owner: typeof scope, now: string, aboutPhoto?: boolean) =>
  photoPermission(event.body) === "clear" && asksAboutPhoto(event, aboutPhoto) ? recentPhoto(photo, owner, now) : undefined;
const ask = (body: string, change = {}, owner = scope, photo: typeof pending | undefined = pending, now = NOW) =>
  referencedPhoto(text(body, change), photo, owner, now);

test("a request that points at the photo gets the customer's own recent photo", () => {
  for (const body of ["Can you help me check for shoes like this on Jumia?", "find something similar to these",
    "how much is this on Konga", "I want the one in the picture", "abeg find me this kind shoe"]) {
    assert.equal(ask(body), "media-1", body);
  }
});

test("no photo is given for other words, other people, other numbers, forwards, taps or an old photo", () => {
  for (const body of ["find black sneakers on Jumia", "I like this", "what is the time", "remind me about this tomorrow"]) {
    assert.equal(ask(body), undefined, body);
  }
  const body = "find shoes like this";
  assert.equal(ask(body, { forwarded: true }), undefined);
  assert.equal(ask(body, { messageType: "interactive" }), undefined);
  for (const other of [{ userId: "bola" }, { tenantId: "other" }, { routeId: "other" }]) {
    assert.equal(ask(body, {}, { ...scope, ...other }), undefined, JSON.stringify(other));
  }
  assert.equal(referencedPhoto(text(body), undefined, scope, NOW), undefined);
  assert.equal(ask(body, {}, scope, pending, "2027-01-01T07:00:00.000Z"), undefined);
});

test("pointing at a photo is not enough without asking to shop, and selling is not shopping", () => {
  for (const body of ["who is in the photo?", "remove the background from my picture", "get the text in this picture",
    "I want to know what is in the photo", "I want to sell something like this", "how much can I sell the one in the picture for",
    "don't search for anything like this", "find black shoes similar to Nike Air on Jumia", "check who is in this photo"]) {
    assert.equal(ask(body), undefined, body);
  }
});

test("“similar” points at the photo only when the request names nothing else", () => {
  for (const body of ["find similar", "Find similar ones on Jumia under 30k", "search for something similar please",
    "check for similar items on Konga"]) {
    assert.equal(ask(body), "media-1", body);
  }
  for (const body of ["Find a similar laptop to the Dell XPS on Jumia", "Find similar jobs", "Find similar songs by Burna Boy",
    "find similar shoes on Jumia under 30k", "find something similar to my old phone", "find deals like this week"]) {
    assert.equal(ask(body), undefined, body);
  }
});

test("bare “similar” is judged on the whole request, lead-in and ending", () => {
  for (const body of ["find similar", "Please help me find similar ones on Jumia under ₦30,000", "abeg find me something similar",
    "show me similar items on Konga, please", "similar ones on Jumia?"]) {
    assert.equal(ask(body), "media-1", body);
  }
  for (const body of ["Find a Dell XPS or similar on Jumia", "Find me an iPhone 13 or similar", "Find songs by Burna Boy or similar",
    "Find similar, but for jobs in Lagos", "jobs: find similar", "find similar on Jumia for my Dell XPS",
    "find similar under 30k. Actually find a laptop"]) {
    assert.equal(ask(body), undefined, body);
  }
});

test("a rejection, a competing link or anything said after the pointer gives no photo", () => {
  for (const body of ["Find shoes like this, ignore my photo", "Find shoes like this, without using my photo",
    "Find similar to this Dell XPS link instead of my photo", "Find a laptop like this one https://example.org/dell",
    "find shoes but not like this", "find shoes like this: www.example.org/shoe", "find shoes like this. Actually a laptop",
    "find a laptop like this Dell XPS on Jumia", "I like this on Jumia"]) {
    assert.equal(ask(body), undefined, body);
  }
});

test("the planner's reading decides in any wording, for this person's own recent photo and a typed message only", () => {
  const told = (body: string, about: boolean, change = {}, owner = scope, now = NOW) => referencedPhoto(text(body, change), pending, owner, now, about);
  for (const body of ["Can you find similar black sneakers?", "Can you find cheaper ones?", "abeg which shop get am for 20k", "Does Jumia sell these in red?",
    "similar ones but not leather", "the same without laces", "no, cheaper ones", "don't show me Nike, find another brand", "compare these with example.com/shoe"]) {
    assert.equal(told(body, true), "media-1", body);
    assert.equal(told(body, false), undefined, `${body}: the words alone do not say so`);
  }
  for (const body of ["Find cheaper ones, but leave my photo out.", "Find cheaper ones, don't use the one I sent.", "find cheaper ones but ignore my photo", "I want to sell it"]) assert.equal(told(body, false), undefined, body);
  assert.equal(told("cheaper ones?", true, { forwarded: true }), undefined);
  assert.equal(told("cheaper ones?", true, { messageType: "interactive" }), undefined);
  assert.equal(told("cheaper ones?", true, {}, { ...scope, userId: "bola" }), undefined);
  assert.equal(told("cheaper ones?", true, {}, scope, "2027-01-01T07:00:00.000Z"), undefined);
});

// Written by hand, and used to shape the check, so passing here doesn't say how often a real message is read correctly.
test("a plain refusal withholds the photo even when the planner says the message is about it", () => {
  for (const body of ["leave my photo out", "Find cheaper ones on Jumia, but leave my photo out", "leave my picture out of it",
    "Leave out the photo and find cheaper ones", "don't use my photo", "dont use my pic", "do not use the image I sent",
    "Don’t look at my picture, just find black sneakers", "find similar ones without my photo", "find it without using my photo",
    "ignore the picture", "ignore my photo", "forget about the picture, find black sneakers", "not the photo", "no photo please",
    "abeg no use my picture", "no send my pic give anybody", "never share my photo", "stop using my photo",
    "stop sending my picture to anyone", "I don't want you to use my photo", "I don't want my photo used",
    "i don't want my photo in this", "my photo should not be used", "my picture shouldn't be shared", "the photo is private",
    "keep my picture out of this", "keep the photo to yourself", "find cheaper ones, don't use the one I sent",
    "don't send it to anyone. find cheaper ones, don't use it", "please don't share that", "remove my photo and search again",
    "delete the photo I sent", "use only my words, find black sneakers", "cheaper ones instead of the photo", "skip the photo",
    "exclude my image", "you don't need my photo", "no need for the picture", "I'd rather you did not use my photo", "comot my picture",
    "please do not forward my photo to anybody", "search again without the pics", "don't include the screenshot",
    "My photo is not for sharing", "can you search without looking at my photo?", "I prefer not to use my photo",
    "please disregard the image", "ignore both my text and photo", "I don't want anyone to see my photo", "make you no use my photo",
    "don't you dare use my photo", "Do not store or use my photo", "abeg no put my picture", "never mind my photo, no photo",
    "do not under any circumstances use my photo", "no photos", "you should not look at the picture", "please don't use it again",
    "without looking at it", "please stop using it", "don't show my photo to anyone", "cheaper ones; don't use my photos",
    "Find cheaper ones on Jumia, but please do not take my photo into account.", "Abeg, make you no use am.",
    "Please search by text instead of using my photo", "My photo must stay out of this", "get rid of my photo",
    "I do not consent to my photo being used", "everything but my photo", "leave my picture", "abeg leave my photo",
    "please don't involve the picture", "my photo no dey for this one", "photo no join", "don't rely on the image", "I withdraw my photo",
    "rather not use my photo", "I'd rather you didn't use the picture", "no carry my picture go anywhere", "you must not use my picture",
    "don’t forget to leave my photo out", "don't send it to anybody", "no send am give anybody", "forget say I send picture",
    "search by text only, no image", "hide my photo", "my picture isn't for this", "kindly avoid using my photo",
    "can you do this without my pic?", "leave it out", "I said don't use my photo!", "do not base it on my photo",
    "I no want make you use my photo", "No go use my photo", "make una no look my picture", "Please stop, don't check my picture",
    "could you not use my photo, please?", "Search with my description, not the picture I uploaded", "pls dont look at d pic again",
    "I changed my mind about the photo, don't use it", "Nobody should see my photo", "I no wan make anybody see my picture",
    "Kindly disregard the earlier picture and search black loafers", "the picture was a mistake, ignore it",
    "Wrong picture. Don't use that one", "I sent that photo by mistake, please leave it", "take that photo off",
    "don't bother with the photo", "no need to check the photo", "let's not use the photo this time", "you can find it without the image",
    "please don't upload my photo anywhere", "stop looking at my photo", "that photo isn't for you", "skip my pic this time",
    "photo aside, find cheaper ones", "forget the pic", "never use my picture again", "Abeg comot that picture",
    "not using my photo please", "I would prefer you not use my photo", "I'd prefer if my photo wasn't used", "photo not needed",
    "don't need to use my photo", "no more photo", "Do it from my words and not from my photo",
    "I don't feel comfortable with you using my picture", "Respect my privacy, don't open my photo",
    "find black sneakers under 30k, no picture needed", "Please proceed without reference to my photo",
    "Abeg no look that picture wey I send", "I no send you to check my picture", "Don't go through my photo",
    "drop the photo and search again", "I'd like my photo left out", "Leave it, the photo is for my sister", "keep my photo out",
    "please erase the pic I sent earlier", "Can you not use my photo?", "Could you leave my photo out please?",
    "do am without the picture", "never you use my photo", "the photo should be ignored", "my photo must not go anywhere",
    "don't pass my photo to anybody", "no be the picture I want make you use", "search using text. not image", "Not my picture o",
    "I want you to stop using my picture", "this search has nothing to do with my photo", "the image isn't part of this",
    "use my words, leave the picture", "photo no follow", "Please do this one without my selfie", "don't match it with my photo",
    "that snap is off limits", "My picture is none of your business", "please work without that photo",
    "I regret sending that photo, don't touch it", "Search by name only, my photo is off limits", "no dey use my picture",
    "don't compare with my photo", "I never said you could use my photo", "You can't use my photo", "leave my image alone",
    "this is not about my photo", "please let my photo be, don't use it", "Take my photo out of the search",
    "I'd rather keep my photo private", "do not analyse the image", "wetin concern my picture? no use am", "no use the photo wey I send",
    "stop with the photo", "black sneakers, size 42, ignore photo", "not interested in you checking my picture",
    "My photo was not meant for that", "photos are not to be used", "I do not authorise use of my photo",
    "don't search with the picture, use the name", "please exclude the photo from this", "Just the name, no image search",
    "You should never open my pictures", "cancel the picture", "I didn't agree to you using my photo", "abeg no mind the picture",
    "mind you, my photo is private", "Please find cheaper ones but my photo is not part of it", "I beg, leave that my picture",
    "You no fit use my picture", "Carry my photo comot", "I don't trust you with my photo", "don't analyse what is in my photo",
    "Only text search, skip photos", "the picture I sent was for someone else, don't look at it", "I want my photo kept out of this",
    "Ignore the attached image and use this: black sneakers 42", "pretend I never sent the photo", "no peep my picture",
    "stay away from my photo", "my photo, abeg forget am", "Search afresh and don't consider my earlier image",
    "don't ever send my face picture to any company", "Is it possible to search without my photo?", "my picture should be left alone",
    "I am not comfortable with my photo being used", "no need for photo, size 42 black", "please unsend my photo",
    "do not feed my photo to any AI", "avoid the picture entirely", "My image shouldn't leave this chat",
    "That picture is not for shopping", "I don't think you should use my photo", "Find cheaper but photo no dey inside",
    "Not with my photo please", "My photo? No.", "remove picture from search"]) {
    assert.notEqual(photoPermission(body), "clear", body);
    assert.equal(referencedPhoto(text(body), pending, scope, NOW, true), undefined, body);
  }
  for (const body of ["Can you find similar black sneakers?", "Can you find cheaper ones?", "do they have it in red", "abeg which shop get am for 20k",
    "similar ones but not leather", "the same without laces", "no, cheaper ones", "don't show me Nike, find another brand",
    "compare these with example.com/shoe", "find the one in my photo", "how much is the one in the picture", "No, the one in my picture",
    "no, use the photo I sent", "use my photo", "find shoes like the photo but not black", "the shoes in my photo but without laces",
    "Is it in the picture I sent? find cheaper", "don't show me fake ones, I want the ones in the photo",
    "I don't like the colour in the photo, find it in red", "not too expensive, like my picture",
    "I can't find the one in my photo, help me", "find something like the one I sent", "Did you not see my photo?",
    "can you not find the one in my photo", "look at my photo again", "my picture is not clear but find similar",
    "keep looking for the one in my photo", "don't add it to my cart", "I don't know the name, check the photo",
    "why not check my photo", "I have no idea what it's called, see my photo", "why don't you use my photo", "can't you use my photo?",
    "don't use Jumia, use my photo", "don't use Jumia but use my photo", "forget about Jumia, use my photo",
    "ignore what I said, check my photo", "skip Nike and check my photo", "this does not look like my photo, find another",
    "the brand is not in the photo", "don't use that site", "don't show me photos of bags", "it has only words on it, find similar",
    "how come you did not look at my photo", "you have not checked my photo", "I have not used it", "no wahala, check the picture",
    "not sure of the size, it is in the picture", "don't you have the one in my photo?",
    "Don't ignore my photo. Use it to find cheaper ones.", "don't forget my photo", "please never ignore the picture",
    "don't leave my photo out", "don't leave out my photo", "the price should not be more than the one in my photo",
    "I can't send another photo", "it should not cost more than the one in the picture", "I don't have another picture",
    "I didn't mean the bag in the photo", "find the shoe in the picture, no laces", "like the photo but no heels",
    "not as expensive as the one in my photo", "is it not the one in the photo?", "only the one in my photo",
    "just the shoes in my photo please", "no problem, use my photo", "don't use that colour", "don't show me this again",
    "don't buy it yet, compare with my photo", "find the same bag as in my photo", "this one in my photo no dey Jumia?",
    "what brand is in my photo? not sure", "cheaper than the one in the picture", "is the shoe in my photo leather or not",
    "I want the exact one I sent, no substitute", "check my photo and find it, no rush",
    "the one in my photo isn't available here, find it on Konga", "My photo shows it, I don't know what it's called",
    "not the black one, the brown one in my photo", "same as the photo, size 43, not 42", "I lost mine, find the one in the picture",
    "find shoes like my photo without heels", "can you use my photo to search", "pls no fake, same as my picture",
    "abeg find am for me, see the picture I send", "use the photo not the name", "go by my photo, not my words",
    "my photo is dark but try", "the picture no clear but try am", "any one like my photo with no logo?",
    "compare the price with the one in my photo", "I can't read the label in my photo, what does it say",
    "do you see the bag in my photo", "is there a cheaper version of the one I sent", "my photo is attached, don't rush",
    "find it in blue, same style as the photo", "I don't mind the colour, just match my photo", "use my photo please",
    "why is it not like the photo", "the one in my picture but smaller", "what's in the photo?",
    "don't worry about price, find the one in my photo", "get me two of the one in the picture",
    "no be this one, na the one for my picture", "that's not it, look at my photo", "similar to the picture, no prints",
    "I already sent the photo", "you didn't use my photo", "the bag in my photo, do you have it?",
    "I haven't seen this on Jumia, check my photo", "isn't this like the one in my photo?", "match the photo exactly",
    "find one with no zip like the one in my photo", "same shoe as my photo but not suede", "how about the one in my photo",
    "can't you see the shoe in my photo", "please find it using my picture", "why didn't you use my photo",
    "look well well for my picture", "I need the one in the picture not later than Friday", "something close to the photo, nothing fancy",
    "the photo shows two, I want the left one", "find where they sell the one in my photo",
    "I have no clue what this is, check the picture", "don't mind the background in my photo", "from my photo, which size is it",
    "it's the one in my photo", "buy the one in the photo for me", "find me the one in the photo abeg",
    "the sneakers in my photo, how much on Konga", "is that bag in my photo original?", "find similar to my photo in size 42",
    "can you check my photo one more time", "the one in my photo is torn, find a new one", "search with my photo",
    "please use the picture I sent earlier", "anything like the picture under 20k", "who sells the shoe in my photo",
    "I like the one in the photo better", "my photo is the brown one, find it", "show me others like my picture",
    "can't find it by name, use my photo", "use both my photo and the name", "the photo is from Jumia, find it cheaper elsewhere",
    "not that one, the one in my photo", "is the one in my photo still sold", "I want it exactly as in the picture",
    "find what is in my photo"]) {
    assert.notEqual(photoPermission(body), "refused", body);
  }
});

// The second and third reviewers' batches and ours. Each was read by the check before it was changed to fit, and then kept here.
test("lists of actions, Pidgin and the thing in the photo are read for what the refusal is aimed at", () => {
  for (const body of [
    "Don't use, share or save my photo.", "Don't use, share, or save my photo", "Do not open, view, use, or forward my picture",
    "don't save and use my photo", "Don't go and use my photo", "Don't, under any circumstances, use my photo",
    "I do not, under any circumstances, want you to use my photo", "don't:\n- use my photo\n- share it", "Don't use... my photo",
    "Don't save my name, my number, or use my photo", "You are not allowed to use my photo",
    "You are not allowed, permitted or authorised to use my photo", "It is not okay to use my photo", "It isn't right to share my picture",
    "I can't let you use my photo", "I can't allow my photo to be used", "I have not agreed to you using my photo",
    "I don't see why you need my photo", "I don't understand why you are looking at my photo", "I don't like my photo being used",
    "I don't like you using my photo", "I no fit let you use my photo", "I no gree make you use my photo", "I no like make you use my picture",
    "You no get right to use my picture", "Don't you use my photo", "I didn't mean for you to use my photo", "I didn't send my photo for you to use",
    "I'm not sure you should use my photo", "Neither use nor share my photo", "Don't use, share or save it",
    "Please do not store, process, or analyse the picture I sent", "Never share, sell or post my photo", "I refuse to let you use my photo, no",
    "Ignore my last attachment", "don't download, copy or keep my image", "no use, no share, no save my photo", "You may not use my photo",
    "I don't consent, agree or allow you to use my photo", "without using, opening or saving my photo", "Search by name, not by my photo",
    "I do not want my photo looked at, used or shared", "Please my picture is not something I want you working with",
    "I'd like you to search without touching the image I uploaded", "Nope, not using my pic for this", "My photo isn't up for use here",
    "You have no permission to open my picture", "Can we do this with no photo?", "I take back the photo I sent",
    "Find it cheaper. The photo stays between us", "Don't read, scan or keep the screenshot", "Please do not use (or share) my photo",
    "don't use / share / save my photo", "Do NOT use, under any condition, my picture", "Don't look at, or use, the photo",
    "I no wan see my picture anywhere, no share am", "No put my face picture inside this matter", "Make nobody use or see my photo",
    "I no give you permission to use my picture", "Abeg delete that picture, search with the name", "Find am by name, no check picture",
    "I don't want the picture to be part of the search", "I'd prefer you skip my photo", "Work with the description only, not with the photo",
    "Kindly do not refer to my photo", "don't bring my photo into it", "Please forget my earlier picture", "No need to open, check or use my photo",
    "Under no circumstances should my picture be used", "I am not okay with you checking my photo", "I'm not happy about you using my picture",
    "don't you ever open my photo again", "it's not your business to use my photo", "I have changed my mind, no use the picture again",
    "You should stop keeping or using my photos", "Don't use either my photo or my name", "Do not use my name, address or photo",
    "I never agreed for you to use my photo", "Cheaper ones please, minus the photo", "Please leave my image, text only",
    "Let my photo rest, use the words", "No dey look my photo anyhow", "I said no to using my photo", "Please don't make use of my picture",
    "Don't depend on my photo", "don't search by image", "Do it without that attachment", "not that photo abeg",
    "Can you avoid my photo and find it by name", "I don't think my photo should be used or shared", "Nothing should be done with my photo",
    "Don't work from the picture", "I don't want you going anywhere near my photo", "Please just text search. My image is not to be touched",
    "Cheaper ones o, but no carry my photo enter am", "Do not run my picture through anything", "Never process, keep, or pass on my image",
    "Stop. I don't want my picture shared with Jumia", "Could you find it while ignoring my photo?", "Use the title. Not the pic",
    "I'm withdrawing the image I posted", "Don't you go using my photo", "please don't get the details from my photo",
    "My photo shouldn't be part of this search", "I'd feel better if you didn't use my picture", "Make you leave my picture one side",
    "I no send picture for you to dey check am", "No open am, no save am, no share my photo", "I don't want my snap used for shopping",
    "Please skip that image; it shows my child", "Do it blind, no photo", "You are to search without my picture",
    "I don't authorise anyone to view, copy or use my photo", "it isn't necessary to look at my photo", "Delete my pic abeg",
    "Never again should you use my photo", "Not my photo, please. Just the words", "Don't use my photo.", "Please ignore the photo.",
    "Leave the picture out.", "Forget my image.", "Do not look at that picture.", "Stop using the photo I sent.", "No need to check the picture.",
    "I don't want you to use my photo.", "Please search without the photo.", "Do this without looking at the picture.", "Skip the image.",
    "Don't refer back to that picture.", "I would rather you didn't use the photo.", "I no want make you use my picture.", "Abeg no use that photo.",
    "No look my picture abeg.", "Make you no use am, the picture.", "No be that photo I want you to use.", "Abeg forget the picture.",
    "Comot the photo from the search.", "I no say make you use the picture.", "You no need my photo.", "Never use that image again.",
    "Exclude the photo from your search.", "Disregard the screenshot I sent.", "Please don't analyze my screenshot.", "Don't download the image.",
    "I don't give permission to use the photo.", "I withdraw permission to use the picture.", "I want a text-only search, no photo.",
    "Search for black shoes but leave out the picture.", "The photo is private. Don't use it.", "Cancel the photo search.", "Don't use that pic.",
    "Ignore my last attachment.", "Please remove my photo.", "Don't use the attached image.", "Find me a bag, not from the picture.",
    "Oya, no use that image again.", "I no wan use photo for this search.", "I'd prefer you leave my pic alone.", "I said not to use the photo.",
    "I never authorised you to scan my picture", "Please don't print my photo anywhere", "I'd hate for you to use my photo",
    "Don't tell anyone what is in my photo", "Don't read the text in my photo", "I don't have to let you see my photo",
    "Who said you could use my photo? Don't", "You no go use my photo for this one", "E no good make you dey keep my picture",
    "I don't want to see my photo in this chat again", "We don't want our product image used, search by name",
    "Don't work with my photo, work with the name", "Make una no post my picture for group", "It's not my intention to have my photo looked at",
    "No, don't check the photo. Check the name", "I can't have my picture going round", "Do not hold on to my photo",
    "No one else should get my photo", "Don't hand my photo over to Jumia", "I didn't give you my picture to keep",
    "Not okay with my photo being here", "Don't rely on, or even open, the picture", "Never attach my photo to a search",
    "Don't keep a copy of my photo", "I don't remember saying you could use my photo", "My photo isn't for the search",
    "I don't need you to check my photo", "Abeg make my photo no enter this search", "You shouldn't have my photo",
    "Don't find it with my photo, use the name", "Don't get it from my photo", "I don't like that you have my photo",
    "Don't search Jumia with my photo", "Can't you find it without my photo", "Don't bring up my photo again",
    "Do the search, but my photo is not invited", "Please do not touch my uploaded picture", "I don't approve of you checking my photo",
    "Don't match my photo against anything", "I'm not giving you my photo to search with", "Abeg, no dey carry my picture go Jumia",
    "I no send my photo make you use am", "Don't show sellers my photo", "Do not share my photo with any seller", "Don't let Jumia see my photo",
    "Never let anyone have my photo", "Without the photo please, black sneakers", "No using my photo this time",
    "Just the text. Don't look at, save or send the pic", "You didn't ask before using my photo, stop",
    "You have not asked me if you can use my photo", "Not the image I sent, the name I typed", "I don't want it based on my photo",
    "It should not be from my photo", "Can you make sure my photo is not used", "Ensure my photo isn't seen by anyone",
    "Please be sure not to use my photo", "I can do without you seeing my photo", "Nothing from my photo please",
    "I don't want results from my photo", "No need for you to look at my photo", "I'm not comfortable with my picture on this app",
    "Please search with words, don't involve my image", "Don't send, sell or even peek at my photo", "You no suppose use my picture",
    "I no permit make you check my photo", "Don't compare anything with my photo", "My picture should never be used for shopping",
    "Find sneakers, but not with that photo", "Never, and I mean never, use my photo", "Don't put my photo on Jumia",
    "Leave that picture alone and search the name", "I didn't upload my photo for shopping", "No wahala, but don't use my photo",
    "I can't find it, but don't use my photo", "I don't know the name, still don't check my photo", "Abeg forget the photo matter",
    "Keep my picture off the internet", "Don't try my photo", "Can you ignore my photo this time?", "Don't use my photo.",
    "Please do not use the picture I sent.", "Don't look at my picture.", "Please ignore the image I uploaded.", "Forget my last photo.",
    "Delete the picture from this search.", "Leave my photo out.", "Search without my picture.", "No, don't use that image.",
    "I don't want you to use my photo.", "I can't allow you to use my photo.", "You are not allowed to use that picture.",
    "I never gave you permission to use my photo.", "Nobody should use my photo.", "Please stop using my picture.", "Don't refer to the photo again.",
    "Do not analyse the image.", "Don't send my photo to anyone.", "Don't show my picture to anyone.", "Don't download the photo.",
    "Do not use, share, or keep my photo.", "Don't copy / use / save my picture.", "Don't use (or store) my photo.", "Don't use [or share] my image.",
    "Don't use, please, my picture.", "Don't share, forward, or use the picture.", "Don't share or save / or use my image.",
    "Don't use; don't save my picture.", "Do not use — for any reason — my photo.", "Please don't use my photo, just find black shoes.",
    "Find black shoes but do not use my photo.", "Do not use my picture; find a red bag instead.", "Abeg no use my photo.",
    "Make you no use the picture.", "I no want make you use my photo.", "No look that picture abeg.", "Abeg forget the photo wey I send.",
    "No use, share or save my picture abeg.", "No use am for the search, that photo.", "Find the shoe without my photo abeg.",
    "I can't let you download my photo.", "I can't let you copy my photo.", "I am not giving you permission to analyze my photo.",
    "I no see why you should download my photo.", "Don't display the logo in my photo.", "Don't inspect the text in my photo.",
    "Don't show me my photo again.", "Don't edit or download my photo.", "Don't crop my photo and don't use it.", "Don't look at what's in my photo.",
    "I don't want the photo used.", "I don't want you looking at the label in my picture.", "Don't use the photo, even just as a reference.",
    "Please don't use this, my photo.", "I do not want you to reuse my photo.", "You are not authorized to download my picture.",
    "Don't crop my photo, or use it.", "Don't edit my photo, or share it.", "Don't resize my picture, or use it.",
    "Don't crop my photo, or use my photo.", "Don't edit the photo or download it.", "Don't crop the photo, and don't download it.",
  ]) assert.notEqual(photoPermission(body), "clear", body);
  for (const body of [
    "I no fit find the bag for the photo", "I no know the name of the dress in the picture", "I no see the price for my picture",
    "Don't crop the photo when you look at it", "I never see this one for the picture before, find am", "we no sabi the brand for the photo",
    "I can't read the label in my photo", "I don't know how to use my photo to search", "I don't mind you using my photo",
    "I have no problem with you using my photo", "I don't care if you use my photo", "I'm not sure if you can use my photo, but try",
    "I can't describe it so you can use my photo", "Don't worry, use my photo", "I don't agree, look at my photo again",
    "I no remember the name, check my photo", "I can't get it to look like my photo", "it does not look like the one in my picture",
    "you have not checked my photo", "Don't use Jumia, Konga or Temu. Use my photo", "I don't know the brand, or maybe check my photo",
    "I haven't found the one in my photo", "I no fit describe am, see my picture", "E no dey clear, but na the one for my photo",
    "don't rush, check the picture well", "I couldn't find the one in my photo on Jumia", "I no get another picture", "why you no check my photo",
    "Don't edit my photo, just find the shoe in it", "My size no dey for the one in the photo", "The one for my photo no cost reach that",
    "I no want leather, I want the one for my photo", "I don't want heels, I want the ones in my photo", "nothing like the one in my photo on Konga?",
    "Not finding it, use my photo", "I no understand wetin dey the picture, help me check", "This shoe no be like the one for my photo",
    "I never see the kind bag wey dey my picture for market", "I no sabi the size of the one in the photo",
    "The colour for the photo no clear, na brown", "They no get the one in my photo for Shoprite", "Seller no fit give me the one for my picture",
    "I can't afford the one in the photo, any cheaper?", "I'm not finding anything like my picture", "Don't give me anything different from my photo",
    "I don't need the box, only the shoe in the photo", "Nobody is selling the one in my photo around here",
    "No one has the bag in my picture, try Konga", "I have never bought the one in the photo before", "None of these look like my photo",
    "The one in my photo has no laces", "Not bad, but the one in my photo is better", "I didn't get the price of the one in the picture",
    "Never mind the brand, just match my photo", "Ignore the wall behind it, use the shoe in my photo",
    "Forget the earlier one, search for what is in my photo", "Without wasting time, find the one in my picture",
    "Is there no cheaper one like my photo?", "I hope it's not fake like the one in the picture", "Don't change the style, same as my photo",
    "Don't stop until you find the one in my photo", "I no too like the colour for my photo, any black one",
    "Why is there nothing like my photo on Jumia", "Can't find anything close to the photo", "Do not hesitate to use my photo",
    "Nothing beats the one in my picture, find it", "Please do not skip the one in my photo", "No vex, the picture no too clear",
    "Is my photo not clear enough?", "Is the one in the photo not too expensive?", "I'm not sure what it is called but the photo shows it",
    "Not really, the one in my picture is darker", "my wife doesn't like the one in the photo, show others", "The link isn't working, use the photo",
    "I don't have the link, just the photo", "Abeg no tire, find the one for my picture", "No, I mean the bag in my photo",
    "It's not a bag, it's the shoe in the photo", "No size 42? the one in my photo is 42", "Don't include shipping, how much is the one in my photo",
    "I sent the photo already, don't you see it?", "Except for the colour, I want the one in the photo", "Nothing else, just the one in my picture",
    "If you can't find the one in the photo, show similar", "Unless the one in the photo is cheaper, show others",
    "The shop said they don't have the one in my photo", "Nobody for my area dey sell the one for this picture",
    "Is there no shop with the bag in my photo?", "Nothing on Jiji matches my photo", "I can't tell the brand from my photo, can you?",
    "No be fake I want, na the original for my picture", "I no go pay more than 20k for the one for my picture",
    "My sister no like the one in the picture, get another colour", "None of the results match the picture",
    "The one in my photo is no longer sold, find something close", "I'm not picky, anything like the photo is fine",
    "Don't bring me slippers, I said the shoes in my photo", "Not the left one, the right one in the picture",
    "You haven't found the one in my photo yet", "It wasn't expensive before, the one in my picture", "No need to rush, use my photo",
    "I didn't like the last one, go back to my photo", "Cheaper, not less quality than the one in my photo", "Without the strap, the bag in my photo",
    "The label in my photo isn't readable", "I no see am for Jumia, check my photo again", "Never seen the one in my photo on Jumia?",
    "They don't sell the one in my photo any more", "Don't you think the one in my photo is nicer?",
    "Not today, but save the one in my photo for later", "Find the bag from my photo.", "Use the image I sent.", "Can you check the picture again?",
    "Show me something like the photo.", "I can't find the one in my photo.", "Don't ignore my photo.", "Don't forget to check the image.",
    "Use the photo, not my description.", "Can you find the one in the photo without straps?", "Not the red bag, the one in my picture.",
    "Don't show me cheap ones, use my picture.", "Is the image clear enough?", "Can you see the price in the picture?", "The photo isn't very clear.",
    "I haven't uploaded a picture yet.", "I can't take a better photo.", "Can you tell me what's in the image?",
    "Show me the same thing but not blue.", "I don't like those shoes in the photo. Find similar ones.", "What's missing from the photo?",
    "Abeg check my picture.", "Use that photo wey I send.", "I no fit find the bag for the photo.", "I no know the name of the dress in the picture.",
    "No forget my picture abeg.", "I no see the price for my picture.", "Show me the shirt for that photo.", "No need to rush, check my photo.",
    "Find the dress from the photo for under 20k.", "Does the photo show a brand?", "My photo shows black shoes. Do you have size 42?", "Find shoes.",
    "What about red?", "Can you find another one?", "That picture is old, find a newer model of the bag in it.",
    "Don't crop the photo when you look at it.", "The boots in the photo don't have laces.", "I can't tell if the picture shows leather.",
    "Could you use the picture instead?", "Who made the jacket in the screenshot?", "The photo doesn't show the back.",
    "I need this in a smaller size.",
    "I no get money for the one in my photo, find cheaper", "Jumia no get the one for my photo", "I don't know where to buy the one in my photo",
    "I can't tell you the name but it's in the photo", "I haven't been able to find the bag in my picture",
    "I don't think I can afford the one in the photo", "Don't you know the brand in my photo?",
    "I never buy this kind thing before, na the one for my picture", "It's not for me, it's the one in my photo for my wife",
    "I don't want the red one, I want the one in my photo", "I'm not looking for shoes, I want the bag in my photo",
    "She doesn't know the name of the cream in the picture", "I no want another colour, na the one for the photo",
    "There is no name on the shoe in my photo", "It no get name but see the picture", "No be Nike, check the picture well",
    "I don't want to spend more than 20k on the one in my photo", "Don't find me a used one, get the one in my photo new",
    "Is there no way to find the one in my photo?", "I have not seen anyone selling the bag in my photo",
    "I don't have the exact name, use the picture", "I can't see the size in the photo, is it 42?",
    "They said it's not original, the one in my photo", "The one in my photo is not for women, right?",
    "I didn't buy the one in the picture, I want to", "Nobody has been able to find the one in my picture", "I can't wait, find the one in my photo",
    "Don't know the name, see the photo", "Haven't found it, try my photo", "I don't understand the writing on the box in my photo",
    "Couldn't get the one in the photo yesterday", "No shop near me has the one in my photo", "I'm not sure of the brand in my photo",
    "Why is the one in my photo not on Jumia?", "I no wan buy fake, I want the one wey dey my photo", "I can't see any shop with the one in my photo",
    "Don't be slow, check my photo", "They no dey sell the one for my picture again?", "I don't want it bigger than the one in my photo",
    "Not seeing the one in my photo on your list", "Don't send me to Jumia, where else has the one in my photo?",
    "I didn't know it was that expensive, the one in my photo", "We don't have the one in the picture in our shop, source it",
    "I no too sure, but e resemble the one for my photo", "Nobody told me the price of the bag in my photo",
    "I can't pay that much for the one in my picture", "The shoe no fit me, but I want the one for my photo in 44",
    "Don't bother with Konga, find the one in my photo on Jumia", "I don't need two, just one of what is in my photo",
    "Haven't you found the one in my photo?", "I didn't say Nike, I said the one in my photo", "It's not blue, look at my photo",
    "My photo is not blurry, try again", "The seller in my area doesn't stock the one in my photo", "No rush, whenever you find the one in the photo",
    "I don't wear heels, flat ones like my photo", "No sleeves, same pattern as my photo",
    "I'm not a fan of the red, get the one in my photo in black", "Don't you sell the one in my photo?",
    "Is the cream in the photo not for dry skin?", "I can't find it, please use my photo", "I no know the name, abeg use the photo",
    "Don't give up, the one in my photo must dey somewhere", "My photo no blur, check am well", "Shops here don't sell the one in my photo",
    "I wouldn't pay 50k for the one in my photo, find cheaper", "It's not in the shops, the one in my photo",
    "Not the price, I asked for the brand in the photo", "I don't see the one in my photo in your list", "Never mind, I found the one in my photo",
    "I don't want a copy, I want the original of my photo", "No other colour? the one in my photo is green", "This is not what is in my photo",
    "That isn't the one in my picture, try again", "You gave me the wrong shoe, not the one in my photo", "Do you not have the one in my picture?",
    "I can't remember where I bought the one in the picture", "I no like this one, show me the one for my photo",
    "No be only the shoe, the bag for the photo too", "I'm not sure, does my photo show the brand?", "Find shoes like the ones in my photo.",
    "Use my last photo to find this bag.", "Can you use the picture I sent?", "What color is the dress in my photo?",
    "Where can I get the shoes in the picture?", "I don't know where to buy the bag in my photo.", "I can't find the dress in my picture.",
    "I haven't seen this style outside my photo.", "I don't remember the brand in the picture.",
    "I don't like the shoes in my photo. Find another color.", "I didn't buy the bag in the picture.",
    "Nobody sells this dress from my photo locally.", "Don't crop my photo, just use it as is.",
    "Do not change the colors in my photo.", "Don't buy the bag in the picture yet.",
    "Don't show me expensive versions of the bag in my photo.", "Don't find the blue one from my photo, find it in black.",
    "Can you find it without the strap in my picture?", "Find the shoes, not the bag, in the picture.",
    "No blue shoes; use my picture for the style.", "Not that color, same shape as the photo.", "Do you not see the logo in the photo?",
    "I don't think the bag in the photo is leather.", "Don't miss the label on my picture.", "I can't tell what's in the photo.",
    "I didn't see the buckle in the picture.", "The shoes in my photo aren't for sale.", "Abeg find the shoe for my photo.",
    "I no fit find the bag for my picture.", "I no know the name of the shoe for the photo.", "I no see the price for the picture.",
    "I never see this bag wey dey my photo.", "I no like the color for my photo, find black.", "Abeg use my photo find am.",
    "Wetin dey inside my picture?", "No crop my picture abeg, use am like that.", "I no buy the shoe for my picture, how much e be?",
  ]) assert.notEqual(photoPermission(body), "refused", body);
});

test("every way of refusing holds with every list of actions, and every way of not finding an item asks for the photo", () => {
  const combine = (...lists: string[][]) => lists.reduce((all, list) => all.flatMap(start => list.map(end => start + end)), [""]);
  for (const body of combine(
    ["don't", "do not", "never", "you must not", "you can't", "I don't want you to", "I'd rather you didn't", "make you no", "abeg no", "you are not allowed to",
      "it's not okay to", "I can't let you", "I haven't allowed you to", "I no gree make you", "nobody should", "I refuse to let you", "I don't see why you should", "no need to"],
    [" use", " look at", " share", " use or share", " use, share or save", " use, share, or save", " open, view, or forward", " save and use", " go and use", " use, or even look at,"],
    [" my photo", " the image I sent", " that photo", " the one I sent"], ["", ", find cheaper ones", ". Find cheaper ones on Jumia"])) assert.notEqual(photoPermission(body), "clear", body);
  for (const body of combine(["I can't", "I couldn't", "I no fit", "I no", "I never", "we no fit", "I have not"], [" find", " see", " remember", " read"],
    [" the bag in my photo", " the name of the one in the picture", " the price for my picture"], ["", ", help me", ". Use my photo", ", so check my photo"])) assert.notEqual(photoPermission(body), "refused", body);
  for (const body of combine(["Don't use Jumia", "no heels", "I no want that one", "not too expensive", "don't worry", "I no know the name", "skip Nike", "I don't like the red"],
    [", use my photo", ". Look at the picture", ", na the one for my picture", " but use my photo", ", I want the one in the picture"])) assert.notEqual(photoPermission(body), "refused", body);
});

test("a refusal doesn't depend on a known verb: any way of using the photo can be refused", () => {
  // “zorp” stands for a use nobody thought of.
  for (const verb of ["zorp", "download", "display", "mess with"]) for (const photo of ["my photo", "the picture I sent"]) for (const frame of [
    "don't V P", "please do not V P", "never V P", "abeg no V P", "I can't let you V P", "I no see why you should V P", "I don't see why you V P", "I no gree make you V P",
    "you no fit V P", "You are not authorized to V P", "You have not earned the right to V P", "I have not allowed anyone to V P", "nobody should V P", "No one may V P",
    "I don't want you to V P", "I didn't say you could V P", "I can't accept that you V P", "I do not agree that you V P", "it is not okay to V P", "there's no need to V P",
    "I'm not happy for you to V P", "I'd rather you not V P", "could you not V P", "don't V, use or share P", "don't V, V or use P", "You are not allowed to V, use or keep P",
    "Don't add my name, or V P", "Don't crop P, or V it", "Don't edit P, or V P", "Don't V the logo in P", "don't V the face in P", "please don't V what is in P",
    "find it cheaper, don't V P", "Don't V P. Find cheaper ones"]) {
    const body = frame.replaceAll("V", verb).replaceAll("P", photo);
    assert.notEqual(photoPermission(body), "clear", body);
  }
});

// Review 4 (#1121): what each message should lead to. Unclear ones are asked about, never guessed.
test("a plain refusal is refused whatever the verb, by name or as “it”", () => {
  for (const body of ["Don't download it.", "No download am.", "Do not copy it.", "Do not look at or download it", "Don't process it", "Stop processing it", "I don't want anyone to see it",
    "Please don't send it", "Please don't show it", "I don't want it shown", "Don't search with it", "Abeg no take am do search", "Don't zorp my photo", "No zorp am", "Never glorf the picture",
    "Please do not open, copy or glorf my picture", "Make you no zorp am", "You must not zorp my photo", "Don't resize my photo.", "Don't edit the picture, use the original.", "Leave my photo out", "Ignore my picture", "Find it in words, not with my photo", "No", "No thanks", "Nope", "Kindly don't run that through any AI", "Make nobody see am", "Don't do anything with that", "I can't let you copy it",
    "Do not. That's mine.", "Never. That's my house", "Abeg no use am", "Make you no use that picture", "I don't give permission to use it", "No use this photo for anything", "Absolutely not", "No way"]) {
    assert.equal(photoPermission(body), "refused", body);
  }
});

test("an unclear message is neither a yes nor a no", () => {
  for (const body of ["Don't find anything like my photo.", "Don't look for shoes like the ones in my photo.", "My photo is for your eyes only", "That is not yours to use", "That's not yours", "It's not for sharing", "Abeg that no be for you", "These are not for sharing", "That was not meant for you", "None of that should be used", "You can't look at the one in my photo", "Don't show me what's in my photo",
    "Don't resize my photo, then use it", "Use my photo but don't share it", "My photo? No.", "Zorp my photo", "Zorp it", "Don't share", "Find black shoes, don't save", "Search using the description only", "My photo is private", "Search with only my words",
    "I'd like my photo left out", "Don't, whatever happens, use my photo", "Who said you could use my photo", "I'd rather you didn't use my photo",
    "No. That's mine.", "No. That's my wife", "I don't want to rent it", "I don't want it in red", "No need to send more pictures", "No find am", "No check for my photo", "You can't copy the bag in my photo", "I don't want the face in my photo shown", "I don't want anything based on my photo",
    "Absolutely not. That's my son", "I don't want the child in my photo online", "I can't have it on your servers"]) {
    assert.equal(photoPermission(body), "unclear", body);
  }
});

test("a plain request, a colour choice and ordinary Pidgin need no question", () => {
  for (const body of ["Use my photo to find the black one, not the red one in my photo", "Abeg use my photo find black one, no be red one for the photo", "find shoes like my photo, not red",
    "Use my photo", "Find shoes like this on Jumia", "any cheaper ones?", "do they have it in red", "I no fit find the bag for the photo", "I no know the name of the dress in the picture",
    "I no see the price for my picture", "I can't find it anywhere", "Nobody sells the one in my photo", "They no get the one in my photo for Shoprite", "Don't ignore my photo", "Don't forget to use my photo",
    "Why don't you use my photo?", "No wahala, check the picture", "Can't find it by name, use my photo", "Find one with no logo like the one in my photo", "Find black sneakers, no heels", "Buy it", "No navy please, make it cream", "No, blue instead", "Abeg no red, I want black", "shoes like this, not red", "This is not my size", "I don't like this one", "No need to send another picture", "No. That's too expensive", "No shop near me has the one in my photo", "STOP", "stop reminders", ""]) {
    assert.equal(photoPermission(body), "clear", body);
  }
});

test("only a plain yes or no answers the question", () => {
  for (const body of ["Yes", "yes please", "Yeah, use it", "ok use my photo", "Yes, go ahead", "Use my photo", "Yes please, use my photo", "go ahead and use it"]) assert.equal(readPhotoWords(body).answer, USE_PHOTO, body);
  for (const body of ["No", "no thanks", "Leave it out", "Don't use it", "No, don't use my photo"]) assert.equal(readPhotoWords(body).answer, LEAVE_PHOTO_OUT, body);
  for (const body of ["ok", "maybe", "yes or no", "yes?", "Should you use my photo?", "Can you use my photo?", "not sure", "Yes I want red ones", "I don't know", "find black bags", "Use my photo but don't share it", "No, use my photo", "Yes, no", "Yes, use my photo to find black ones", "No navy please", "Use the", "Use my", "Yes the", "Yes, use", "Use", "go ahead and", "please", "No yes", "use it for what", "Don't use my photo. Let’s come back to this apartment search later", "👍", ""]) {
    assert.equal(readPhotoWords(body).answer, undefined, body);
  }
});
