const { io } = require("socket.io-client");

const SERVER =  "http://localhost:4001";

const CLIENTS = 100;
const DURATION_MS = 10000;
const SEND_INTERVAL_MS = 500;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function connectClient() {
    return new Promise((resolve, reject) => {
        const socket = io(SERVER, {
            transports: ["websocket"]
        });

        socket.once("connect", () => resolve(socket));
        socket.once("connect_error", reject);
    });
}

async function main() {
    const sockets = [];
    const latencies = [];

    let sent = 0;
    let received = 0;

    try {
        // Connect all simulated players
        for (let i = 0; i < CLIENTS; i++) {
            sockets.push(await connectClient());
        }

        console.log(`${CLIENTS} clients connected`);

        // First client creates a room
        const host = sockets[0];

        const room = await new Promise(resolve => {
            host.emit("createRoom", { name: "Player-0" }, resolve);
        });

        if (!room.ok) throw new Error("Room creation failed");

        // Remaining clients join the same room
        for (let i = 1; i < CLIENTS; i++) {
            const result = await new Promise(resolve => {
                sockets[i].emit(
                    "joinRoom",
                    { roomId: room.roomId, name: `Player-${i}` },
                    resolve
                );
            });

            if (!result.ok) throw new Error("Join failed");
        }

        console.log(`All clients joined room ${room.roomId}`);

        // Every client listens for strokes from other players
        sockets.forEach(socket => {
            socket.on("stroke", data => {
                received++;

                if (data.sentAt) {
                    latencies.push(Date.now() - data.sentAt);
                }
            });
        });

        // Each client sends a stroke every 100ms
        const timers = sockets.map((socket, index) =>
            setInterval(() => {
                const sentAt = Date.now();

                socket.emit("stroke", {
                    sender: index,
                    sentAt,
                    points: [{ x: 10, y: 20 }],
                    color: "#000000",
                    size: 2,
                });

                sent++;
            }, SEND_INTERVAL_MS)
        );

        const start = Date.now();
        await sleep(DURATION_MS);

        timers.forEach(clearInterval);

        // Allow outstanding messages to arrive
        await sleep(1000);

        const elapsed = (Date.now() - start) / 1000;

        const sorted = [...latencies].sort((a, b) => a - b);
        const percentile = p =>
            sorted.length
                ? sorted[Math.ceil(p * sorted.length) - 1]
                : 0;

        console.log("\n===== LOAD TEST RESULTS =====");
        console.log("Concurrent clients:", CLIENTS);
        console.log("Duration:", DURATION_MS / 1000, "seconds");
        console.log("Messages sent:", sent);
        console.log("Messages received:", received);
        console.log("Expected deliveries:", sent * (CLIENTS - 1));
        console.log(
            "Delivery percentage:",
            (received / (sent * (CLIENTS - 1)) * 100).toFixed(2) + "%"
        );
        console.log(
            "Throughput:",
            (received / elapsed).toFixed(2),
            "deliveries/sec"
        );
        console.log(
            "Average latency:",
            latencies.length
                ? (latencies.reduce((a, b) => a + b, 0) /
                    latencies.length).toFixed(2) + " ms"
                : "N/A"
        );
        console.log("p95 latency:", percentile(0.95), "ms");
        console.log("p99 latency:", percentile(0.99), "ms");

    } catch (error) {
        console.error("Load test failed:", error);
    } finally {
        sockets.forEach(socket => socket.disconnect());
    }
}

main();