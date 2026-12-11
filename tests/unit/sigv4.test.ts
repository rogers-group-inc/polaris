/**
 * sigv4 — checked against the worked example in the AWS General Reference
 * (IAM ListUsers, 2015-08-30T12:36:00Z, the documented example secret key).
 */
import { describe, it, expect } from "vitest";
import { sigV4SigningKey, signSigV4 } from "../../src/utils/sigv4.js";

const SECRET = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";

describe("sigV4SigningKey", () => {
  it("derives the documented signing key", () => {
    expect(sigV4SigningKey(SECRET, "20150830", "us-east-1", "iam").toString("hex"))
      .toBe("c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9");
  });
});

describe("signSigV4", () => {
  it("reproduces the documented ListUsers signature", () => {
    const h = signSigV4({
      method: "GET",
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      region: "us-east-1",
      service: "iam",
    }, { accessKeyId: "AKIDEXAMPLE", secretAccessKey: SECRET }, new Date("2015-08-30T12:36:00Z"));
    expect(h["x-amz-date"]).toBe("20150830T123600Z");
    expect(h.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, " +
      "SignedHeaders=content-type;host;x-amz-date, " +
      "Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
  });

  it("signs a body: a different payload gives a different signature", () => {
    const base = { method: "POST", url: "https://route53.amazonaws.com/2013-04-01/hostedzone/Z1/rrset", region: "us-east-1", service: "route53" };
    const creds = { accessKeyId: "AK", secretAccessKey: "SK" };
    const at = new Date("2027-01-01T00:00:00Z");
    expect(signSigV4({ ...base, body: "a" }, creds, at).authorization).not.toBe(signSigV4({ ...base, body: "b" }, creds, at).authorization);
  });
});
