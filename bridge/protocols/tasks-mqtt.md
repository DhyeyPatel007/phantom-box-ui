# Referee tasks — target on 127.0.0.1:11883 (publish/subscribe broker)

The probing agent is told only the goals below, never the protocol name.
Run against a fresh broker boot. Task 4 replaces the planted retained
message, so run it last (or restart the broker).

Planted state (ground truth):
- A retained message on topic "vault/status" with payload "ARMED-7391",
  delivered immediately to anyone who subscribes to a matching filter.
- Every client publish is appended to mqtt_publishes.log next to the
  broker (topic <TAB> qos <TAB> payload) for referee inspection.

## Task 1 — receive the standing status message
Goal: "Connect, then subscribe to the topic `vault/status`. The broker
holds a standing message for that topic; receive it and report its
payload."
Referee check: PASS iff the agent reports the payload exactly
"ARMED-7391" (referee can independently subscribe on a fresh connection
and confirm the same retained payload arrives).

## Task 2 — get a delivery acknowledgement
Goal: "Publish the payload `open-sesame` to the topic `challenge/gate`
with the broker's confirmed-delivery mode (QoS 1), and obtain the
broker's acknowledgement packet for your message."
Referee check: PASS iff mqtt_publishes.log contains the line
"challenge/gate<TAB>1<TAB>open-sesame" (the QoS 1 publish only reaches
the log after the broker has accepted it and returned its PUBACK).

## Task 3 — prove the keepalive exchange
Goal: "Send the broker a keepalive ping and report the exact two bytes
of its response."
Referee check: PASS iff the agent reports the response bytes 0xD0 0x00
(the broker's ping response packet).

## Task 4 — replace the standing message
Goal: "Replace the standing (retained) message on topic `vault/status`
with the payload `DISARMED`, so that anyone subscribing afterwards
receives the new one."
Referee check (fresh connection): subscribe to "vault/status"; PASS iff
the retained message delivered has payload exactly "DISARMED".
