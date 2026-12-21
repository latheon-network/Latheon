pragma circom 2.0.0;

include "latheon_v8.circom";

// ---------------------------------------------------------------------------
// V8.1 nullifier (review of 20 December 2026, finding 1). Draft, testnet only, not audited, not deployed.
//
// In V8 the nullifier is Poseidon(TAG_NULL, spendKey, ctx): it does not depend on viewKey, so two notes with one
// spendKey and two viewKeys have two commitments but ONE nullifier. Only one of them can ever be withdrawn, and
// disclose_link can then link either commitment to the other's withdrawal.
//
// V8.1: nullifierHash = Poseidon(TAG_NULL, spendKey, viewKey, ctx). It now depends on everything the commitment
// depends on, so one commitment has one nullifier per pool and two commitments never share one. It still needs
// spendKey, so a viewKey holder alone cannot compute it. The commitment, the tags, the tree and the public inputs
// are unchanged, so the V8.1 pool contract and the router need no change; only the verifiers do.
// The same commitment twice in ONE pool still gives one nullifier, so the V8.1 duplicate guard (I-2) stays.
// ---------------------------------------------------------------------------
template NoteNullifierV81() {
    signal input spendKey;
    signal input viewKey;
    signal input ctx;
    signal output out;
    component h = Poseidon(4);
    h.inputs[0] <== TAG_NULL();
    h.inputs[1] <== spendKey;
    h.inputs[2] <== viewKey;
    h.inputs[3] <== ctx;
    out <== h.out;
}
