
const { io } = require("socket.io-client");

const SERVERS = [
    { name: "Original", url: "http://localhost:4001" },
    { name: "Optimized", url: "http://localhost:4000" }
];

const CLIENTS = 100;
const DURATION_MS = 10000;
const SEND_INTERVAL_MS = 10;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function connectClient(url) {
    return new Promise((resolve, reject) => {
        const socket = io(url, {
            transports: ["websocket"],
            reconnection: false
        });

        socket.once("connect", () => resolve(socket));
        socket.once("connect_error", reject);
    });
}

function percentile(values, p) {
    if (!values.length) return 0;

    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.ceil(p * sorted.length) - 1];
}

async function runTest(server) {
    const sockets = [];
    const latencies = [];

    let sent = 0;
    let received = 0;
    let receivedEvents = 0;

    try {
        console.log(`\nConnecting to ${server.name}: ${server.url}`);

        // Connect all clients
        for (let i = 0; i < CLIENTS; i++) {
            sockets.push(await connectClient(server.url));
        }

        console.log(`${CLIENTS} clients connected`);

        const host = sockets[0];

        // Create room
        const room = await new Promise(resolve => {
            host.emit("createRoom", { name: "Player-0" }, resolve);
        });

        if (!room?.ok) throw new Error("Room creation failed");

        // Join remaining clients
        for (let i = 1; i < CLIENTS; i++) {
            const result = await new Promise(resolve => {
                sockets[i].emit(
                    "joinRoom",
                    {
                        roomId: room.roomId,
                        name: `Player-${i}`
                    },
                    resolve
                );
            });

            if (!result?.ok) {
                throw new Error(`Player ${i} failed to join`);
            }
        }

        console.log(`All clients joined room ${room.roomId}`);

        // Process one logical stroke
        function processStroke(stroke) {
            received++;

            if (stroke?.sentAt) {
                latencies.push(Date.now() - stroke.sentAt);
            }
        }

        // Listen to both server event formats
        sockets.slice(1).forEach(socket => {
            socket.on("stroke", stroke => {
                receivedEvents++;
                processStroke(stroke);
            });

            socket.on("strokes", batch => {
                receivedEvents++;

                if (Array.isArray(batch)) {
                    batch.forEach(processStroke);
                }
            });
        });

        // Start a round so the host is authorized as drawer
        const startResult = await new Promise(resolve => {
            host.emit("startRound", {}, resolve);
        });

        if (startResult && startResult.ok === false) {
            throw new Error("Could not start round");
        }

        // Allow round-start events to settle
        await sleep(1000);

        console.log("Starting stroke generation...");

        const start = Date.now();

        const timer = setInterval(() => {
            const sentAt = Date.now();

            host.emit("stroke", {
                id: sent,
                sender: 0,
                sentAt,
                points: [{ x: 10, y: 20 }],
                color: "#000000",
                size: 2,
                isEnd: false
            });

            sent++;
        }, SEND_INTERVAL_MS);

        await sleep(DURATION_MS);

        clearInterval(timer);

        // Allow queued/batched messages to arrive
        await sleep(1500);

        const elapsedSeconds = DURATION_MS / 1000;
        const expected = sent * (CLIENTS - 1);

        const averageLatency = latencies.length
            ? latencies.reduce((sum, value) => sum + value, 0)
                / latencies.length
            : 0;

        const result = {
            name: server.name,
            clients: CLIENTS,
            duration: elapsedSeconds,
            sent,
            received,
            expected,
            delivery: expected
                ? (received / expected) * 100
                : 0,
            throughput: received / elapsedSeconds,
            averageLatency,
            p95: percentile(latencies, 0.95),
            p99: percentile(latencies, 0.99),
            broadcastEvents: receivedEvents,
            latencySamples: latencies.length
        };

        console.log(`\n===== ${server.name.toUpperCase()} RESULTS =====`);
        console.log("Clients:", result.clients);
        console.log("Duration:", result.duration, "seconds");
        console.log("Logical strokes sent:", result.sent);
        console.log("Logical deliveries:", result.received);
        console.log("Expected deliveries:", result.expected);
        console.log("Delivery:", result.delivery.toFixed(2) + "%");
        console.log("Throughput:", result.throughput.toFixed(2), "deliveries/sec");
        console.log("Average latency:", result.averageLatency.toFixed(2), "ms");
        console.log("p95 latency:", result.p95, "ms");
        console.log("p99 latency:", result.p99, "ms");
        console.log("Broadcast events received:", result.broadcastEvents);

        return result;

    } finally {
        sockets.forEach(socket => socket.disconnect());
    }
}

async function main() {
    const results = [];

    for (const server of SERVERS) {
        try {
            results.push(await runTest(server));
        } catch (error) {
            console.error(`\n${server.name} test failed:`, error.message);
            break;
        }

        // Give the machine a short recovery period
        await sleep(2000);
    }

    if (results.length === 2) {
        const [before, after] = results;

        const improvement = before.averageLatency > 0
            ? ((before.averageLatency - after.averageLatency)
                / before.averageLatency) * 100
            : 0;

        console.log("\n========== COMPARISON ==========");
        console.log("Original average latency:", before.averageLatency.toFixed(2), "ms");
        console.log("Optimized average latency:", after.averageLatency.toFixed(2), "ms");
        console.log("Average latency improvement:", improvement.toFixed(2) + "%");

        console.log("Original p95:", before.p95, "ms");
        console.log("Optimized p95:", after.p95, "ms");

        console.log("Original delivery:", before.delivery.toFixed(2) + "%");
        console.log("Optimized delivery:", after.delivery.toFixed(2) + "%");
    }
}

main();
