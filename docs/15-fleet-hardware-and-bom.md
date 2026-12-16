# Guide 15: Fleet Hardware & Bill of Materials

> **What to buy for nodes 2 and 3** — The house fleet is three nodes. Node 1 already exists. This page records the finalized mix, the Adafruit product IDs from [Guide 08](./08-enclosure-hardware-plan.md), and the cable rule for every new case. It does not change the printed Node 1 enclosure or the SpeakCAD prompt.

`docs/14-multi-room-energy-and-experiments.md` stays reserved for the later software write-up in the [multi-room plan](./plans/2026-11-27-multi-room-energy-experiments.md).

---

## 1. The Three Nodes

| Node | Role | Room | Boards | Case |
| :--- | :--- | :--- | :--- | :--- |
| **1** | Full hub (already built) | Master bedroom | ESP32-S3 Feather + SCD-40 + PMSA003I | Keep the printed enclosure, including its 300 mm cables and spool posts |
| **2** | Full hub (buy and print) | Assigned when the node is provisioned | ESP32-S3 Feather + SCD-40 + PMSA003I | New, smaller print: shortest cables that reach, no spool posts |
| **3** | CO₂ satellite (buy and print) | Assigned when the node is provisioned | ESP32-S3 Feather + SCD-40 | New compact print ([`speakcad-satellite-prompt.txt`](../enclosure/speakcad-satellite-prompt.txt)): one short cable, no spool posts, no particle sensor |

Nodes 1 and 2 measure CO₂, temperature, humidity, and particulate matter. Node 3 measures CO₂, temperature, and humidity only. A missing particle sensor stays a missing sensor. It is not a zero reading.

---

## 2. Parts Already Specified in Guide 08

These are the same headerless Adafruit boards used in the Node 1 hub. Dimensions and the existing case layout stay in [Guide 08](./08-enclosure-hardware-plan.md).

| Board | Adafruit PID | Measures | I2C address |
| :--- | :--- | :--- | :--- |
| ESP32-S3 Feather | **5477** | Wi-Fi host, STEMMA QT port, NeoPixel | Host |
| SCD-40 | **5187** | CO₂, temperature, relative humidity | `0x62` |
| PMSA003I | **4632** | PM1.0, PM2.5, PM10, and particle counts | `0x12` |

Guide 08 does not assign a product ID to the STEMMA QT cables or the USB power cable. Buy those by length and by "data-capable," not by an invented PID.

---

## 3. Buy List for Nodes 2 and 3

Node 1 is already assembled. Do not buy another set for it.

| Buy | Qty | Goes on | Notes |
| :--- | ---: | :--- | :--- |
| ESP32-S3 Feather (PID 5477) | **2** | Node 2 and Node 3 | Headerless, same board as Node 1 |
| SCD-40 (PID 5187) | **2** | Node 2 and Node 3 | Headerless |
| PMSA003I (PID 4632) | **1** | Node 2 only | Node 3 has no particle sensor |
| STEMMA QT cable, **50 mm** | **3** | 2 on Node 2, 1 on Node 3 | Default length. See the cable rule below |
| STEMMA QT cable, **100 mm** | **0** | Only a link that cannot sit at 50 mm | Do not buy these up front |
| Data-capable USB-C cable | **2** | One per new node | Charge-only cables power the board and hide `CIRCUITPY` |

Node 2 is a daisy chain, so it needs two cables: Feather → SCD-40 → PMSA003I. Node 3 needs one cable: Feather → SCD-40. That is three 50 mm cables.

---

## 4. Cable and Case Rule

Do not buy 300 mm STEMMA QT cables for new nodes, and do not print spool posts into new cases. The 300 mm coils and the two spool posts belong only to the Node 1 enclosure that is already printed.

- **Node 3:** one 50 mm STEMMA QT cable. Use a 100 mm cable only if the Feather and SCD-40 cannot sit close enough for 50 mm.
- **Node 2:** the same rule on each hop. Use the shortest cable that reaches, starting at 50 mm and stepping to 100 mm only for a hop that cannot sit that close. Dropping the spool posts is what lets this case be smaller than Node 1.
- **Node 1:** leave the printed case, the 300 mm cables, and the spool posts as they are.

Inside a full hub the electrical order is still Feather → SCD-40 → PMSA003I, as in [Guide 08](./08-enclosure-hardware-plan.md#step-by-step-internal-cable-routing--assembly-order). A satellite is Feather → SCD-40 and stops there.

---

## 5. Parts Left Out

These stay off the fleet. They add cost and another device on the bus without a reading this house uses.

| Skipped | Why it is out |
| :--- | :--- |
| SGP41 | VOC / NOx is not part of this fleet |
| DPS310 and BMP390 | No extra pressure sensor |
| VEML7700 | No light sensor |
| 300 mm STEMMA QT cables | Too long for any new case |
| Spool posts on new prints | Only the existing Node 1 case keeps them |
