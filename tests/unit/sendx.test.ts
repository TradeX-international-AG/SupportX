import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapProviders, mapShippingInformation, mapShippingPackage, restMessages } from "../../packages/connectors/plentymarkets/adapter.ts";
import { GelClient, gelCountry, gelShipmentParams, parseGelResponse } from "../../packages/connectors/gel/import.ts";
import { fillTemplate, formatKg, labelFileName, parseKg, parseStatusId, SENDX_DEFAULT_BODY, SENDX_DEFAULT_SUBJECT, unknownPlaceholders, validExternalOrderId } from "../../packages/core/sendx.ts";

describe("SendX helpers", () => {
  it("fills subject and text, keeps unknown placeholders visible", () => {
    const values = { sendungsnummer: "00340434161094042557", bestellnummer: "302-4417785-6630712", auftrag: "2541876", empfaenger: "Jana Becker, 29410 Salzwedel", gewicht: "17,0 kg", absender: "Lars", dienstleister: "DHL" };
    assert.equal(fillTemplate("Versandauftrag Dachbox – DHL-Label {sendungsnummer} (Amazon {bestellnummer})", values, { singleLine: true }), "Versandauftrag Dachbox – DHL-Label 00340434161094042557 (Amazon 302-4417785-6630712)");
    assert.match(fillTemplate(SENDX_DEFAULT_BODY, values), /Auftrag 2541876 mit dem angehängten DHL-Label/);
    assert.equal(fillTemplate("{foo} {auftrag}", values), "{foo} 2541876");
    assert.equal(fillTemplate("A {empfaenger}", { empfaenger: "x\ny" }, { singleLine: true }), "A x y");
    assert.deepEqual(unknownPlaceholders(SENDX_DEFAULT_SUBJECT), []);
    assert.deepEqual(unknownPlaceholders("{sendungsnr} {auftrag} {sendungsnr}"), ["sendungsnr"]);
  });

  it("reads weights, status and order numbers strictly", () => {
    assert.equal(parseKg("17,0"), 17000);
    assert.equal(parseKg("17.25 kg"), 17250);
    assert.equal(parseKg(31.5), 31500);
    assert.equal(parseKg("31,6"), null);
    assert.equal(parseKg("0"), null);
    assert.equal(parseKg("abc"), null);
    assert.equal(formatKg(17000), "17,0 kg");
    assert.equal(formatKg(undefined), "–");
    assert.equal(parseStatusId("5.3"), 5.3);
    assert.equal(parseStatusId("5,3"), 5.3);
    assert.equal(parseStatusId("x"), null);
    assert.equal(validExternalOrderId("302-4417785-6630712"), true);
    assert.equal(validExternalOrderId("a b"), false);
    assert.equal(labelFileName("0034/04"), "DHL-Label-003404.pdf");
  });

  it("maps plenty shipping answers", () => {
    assert.deepEqual(mapProviders(["DHLShipping", { shippingServiceProviderCode: "DpdCloudService", name: "DPD" }, "DHLShipping"]), [{ id: "DHLShipping", name: "DHLShipping" }, { id: "DpdCloudService", name: "DPD" }]);
    assert.deepEqual(mapShippingInformation({ shippingStatus: "registered", shippingServiceProvider: "DHLShipping", registrationAt: "2026-12-07T10:42:00+01:00" }), { registered: true, status: "registered", provider: "DHLShipping", registeredAt: "2026-12-07T10:42:00+01:00" });
    assert.equal(mapShippingInformation({ shippingStatus: "canceled" }).registered, false);
    assert.equal(mapShippingInformation({}).registered, false);
    assert.equal(mapShippingInformation({ shippingStatus: "something_new" }).registered, true, "unknown status counts as registered: never register twice");
    const pdf = Buffer.from("%PDF-1.4 x").toString("base64");
    assert.deepEqual(mapShippingPackage({ id: 5, packageId: 3, weight: 17000, packageNumber: " 0034 ", labelBase64: pdf }), { id: "5", packageNumber: "0034", packageTypeId: "3", weightG: 17000, labelPdf: Buffer.from("%PDF-1.4 x") });
    assert.equal(mapShippingPackage({ id: 5, labelBase64: Buffer.from("<html>").toString("base64") }).labelPdf, undefined, "not a PDF");
    assert.deepEqual(restMessages({ error: ["Adresse unvollständig"], success: [] }), ["Adresse unvollständig"]);
  });

  it("GEL: reads the XML answers of the specification and builds the create parameters", async () => {
    const ok = parseGelResponse('<?xml version="1.0" encoding="UTF-8"?>\n<response>\n<status>OK</status>\n<snr>0990011291</snr>\n<labeldata>\nJVBE\nRi0x\n</labeldata>\n</response>');
    assert.deepEqual(ok, { status: "OK", hints: [], snr: "0990011291", labeldata: "JVBERi0x" });
    const failed = parseGelResponse("<?xmlversion=\"1.0\" encoding=\"UTF-8\"?>\n<response>\n<status>FAILED</status>\n<hints><hint>\nSendung nicht gefunden (SNR= , Referenz= 000001, CNR= ) - Sendung nicht eindeutig\n</hint></hints>\n<snr/>\n<labeldata/>\n</response>");
    assert.equal(failed?.status, "FAILED");
    assert.equal(failed?.snr, "");
    assert.match(failed!.hints[0]!, /^Sendung nicht gefunden/);
    assert.equal(parseGelResponse("<html>Wartung</html>"), null);
    assert.equal(gelCountry("de"), "D");
    assert.equal(gelCountry("SI"), "SLO");
    assert.equal(gelCountry("US"), null);
    const params = new Map(gelShipmentParams({
      sender: { name1: "Lager", street: "Werkstr. 1", postalCode: "76189", city: "Karlsruhe", countryCode: "DE" },
      receiver: { name1: "Jana Becker", street: "Lindenweg 12", postalCode: "29410", city: "Salzwedel", countryCode: "AT" },
      reference: "SendX 1", service: "O", weightG: 17001, description: "Dachbox | schwarz",
    }));
    assert.equal(params.get("ccountry"), "A");
    assert.equal(params.get("colli"), "|18||||Dachbox schwarz", "whole kg up, no field separator in the text");
    assert.equal(params.get("export"), "n");
    assert.throws(() => gelShipmentParams({ sender: { name1: "L", street: "S", postalCode: "1", city: "C", countryCode: "DE" }, receiver: { name1: "J", street: "S", postalCode: "1", city: "C", countryCode: "US" }, reference: "r", service: "O", weightG: 1000 }), /nur auf Anfrage/);

    // The key goes in the form body, never in the URL; only the official host is allowed.
    let seen: { url: string; body: string } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url: String(url), body: String(init.body) };
      return new Response("<response><status>OK</status><snr>calculation</snr><labeldata/></response>", { status: 200 });
    }) as unknown as typeof fetch;
    const client = new GelClient({ apiKey: "0123456789abcdef0123", depot: "99", customerNo: "89", allowTestEndpoints: false, fetchImpl });
    assert.equal((await client.checkAccess({ countryCode: "DE", postalCode: "76189", service: "O" })).ok, true);
    assert.equal(seen!.url, "https://www.service.equicon.de/gel/api/import");
    assert.match(seen!.body, /key=0123456789abcdef0123/);
    assert.throws(() => new GelClient({ apiKey: "0123456789abcdef0123", depot: "99", customerNo: "89", apiUrl: "https://evil.example/gel/api/import", allowTestEndpoints: false }), /Nicht erlaubter Endpunkt/);
  });
});
