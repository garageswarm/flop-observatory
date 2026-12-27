# Testnet runtime 1014058

Carrier block 1769695 still names flop-testnet 1014057 in System.LastRuntimeUpgrade. Its resulting state exposes 1014058. Block 1769696 is the first execution of 1014058. switch.json holds the genesis answer, those two block hashes, and the two LastRuntimeUpgrade answers.

metadata.scale is the 524440 byte metadata blob whose SHA-256 is the candidate row. The shape file is shapes/flop-testnet-1014058.json, derived from those bytes.

1769695.events, 1769696.events and 1885204.events are the System.Events bytes of three blocks: the carrier, which executed 1014057, and two which executed 1014058. vectors.json records for each the executing runtime, the byte length, the SHA-256 of the bytes, the event count and the SHA-256 of the decoded events, one compact JSON object per line.

The reviewed line admits the runtime only. No channel record of 1014058 has a reviewed decoder, so its values are withheld.

The boundary and the metadata were sampled from one node, with no independent consensus or finality proof.

These answers come from one node. They are no consensus proof.
