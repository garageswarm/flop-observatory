# Testnet runtime 1014057

Carrier block 1497059 still names flop-testnet 1014049 in System.LastRuntimeUpgrade. Its resulting state exposes 1014057. Block 1497060 is the first execution of 1014057. switch.json holds the genesis answer, those two block hashes, and the two LastRuntimeUpgrade answers.

metadata.scale is the 513805 byte metadata blob whose SHA-256 is the candidate row. The shape file is shapes/flop-testnet-1014057.json, derived from those bytes.

1497292.events, 1508032.events and 1518642.events are the System.Events bytes of three blocks that executed this runtime. cooperative-credit-counts.json records each block's event total and the counts of CooperativeSettleCreditUpdated, CooperativeCreditRecorded and CooperativeCreditSkipped. Every count is a decimal string. Those three events occur zero times in these three blobs.

The layout vector in the decode test is constructed, not captured. The captured blobs hold none of these events.

The boundary and the metadata were sampled from one node, with no independent consensus or finality proof.

These answers come from one node. They are no consensus proof.
