const express    = require("express");
const cors       = require("cors");
const path       = require("path");
const fs         = require("fs");
const { ethers } = require("ethers");
const { Client, GatewayIntentBits, EmbedBuilder, REST, Routes, SlashCommandBuilder } = require("discord.js");

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ============================================================
// DATA STORAGE (JSON file — no DB needed)
// ============================================================
const DATA_DIR   = path.join(__dirname, "../data");
const PLAYERS_F  = path.join(DATA_DIR, "players.json");
const TOURNEY_F  = path.join(DATA_DIR, "tournaments.json");
const ADMINS_F   = path.join(DATA_DIR, "admins.json");

function readJSON(file, def = []) {
    try { return JSON.parse(fs.readFileSync(file, "utf-8")); }
    catch { return def; }
}
function writeJSON(file, data) {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// Init data files
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(PLAYERS_F))  writeJSON(PLAYERS_F,  []);
if (!fs.existsSync(TOURNEY_F))  writeJSON(TOURNEY_F,  []);
if (!fs.existsSync(ADMINS_F))   writeJSON(ADMINS_F,   [
    { username: "admin", password: "admin123", role: "superadmin" }
]);

// ============================================================
// AUTH MIDDLEWARE
// ============================================================
function authMiddleware(req, res, next) {
    const token = req.headers["x-admin-token"];
    if (!token) return res.status(401).json({ error: "Unauthorized" });
    const admins = readJSON(ADMINS_F);
    const admin  = admins.find(a => a.username === token.split(":")[0] && a.password === token.split(":")[1]);
    if (!admin) return res.status(401).json({ error: "Invalid credentials" });
    req.admin = admin;
    next();
}

// ============================================================
// USDC CONTRACT
// ============================================================
const USDC_ABI = [
    "function transfer(address to, uint256 amount) returns (bool)",
    "function balanceOf(address owner) view returns (uint256)",
    "function decimals() view returns (uint8)",
];

const NETWORKS = {
    mainnet: {
        rpc:  process.env.MAINNET_RPC || "https://eth-mainnet.g.alchemy.com/v2/demo",
        usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
        name: "Ethereum Mainnet",
        explorer: "https://etherscan.io/tx/",
    },
    sepolia: {
        rpc:  process.env.SEPOLIA_RPC || "https://rpc.sepolia.org",
        usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
        name: "Sepolia Testnet",
        explorer: "https://sepolia.etherscan.io/tx/",
    },
};

// Reward structure
const REWARDS = [15, 12, 11, 9, 8, 6, 5, 4, 3, 2]; // USD per rank

// ============================================================
// API ROUTES — AUTH
// ============================================================
app.post("/api/auth/login", (req, res) => {
    const { username, password } = req.body;
    const admins = readJSON(ADMINS_F);
    const admin  = admins.find(a => a.username === username && a.password === password);
    if (!admin) return res.status(401).json({ error: "Invalid credentials" });
    res.json({ token: `${username}:${password}`, role: admin.role, username });
});

app.get("/api/auth/admins", authMiddleware, (req, res) => {
    if (req.admin.role !== "superadmin") return res.status(403).json({ error: "Forbidden" });
    const admins = readJSON(ADMINS_F).map(a => ({ username: a.username, role: a.role }));
    res.json({ admins });
});

app.post("/api/auth/admins", authMiddleware, (req, res) => {
    if (req.admin.role !== "superadmin") return res.status(403).json({ error: "Forbidden" });
    const { username, password, role = "admin" } = req.body;
    if (!username || !password) return res.status(400).json({ error: "Username and password required" });
    const admins = readJSON(ADMINS_F);
    if (admins.find(a => a.username === username)) return res.status(400).json({ error: "Username exists" });
    admins.push({ username, password, role });
    writeJSON(ADMINS_F, admins);
    res.json({ success: true });
});

app.delete("/api/auth/admins/:username", authMiddleware, (req, res) => {
    if (req.admin.role !== "superadmin") return res.status(403).json({ error: "Forbidden" });
    let admins = readJSON(ADMINS_F);
    admins = admins.filter(a => a.username !== req.params.username);
    writeJSON(ADMINS_F, admins);
    res.json({ success: true });
});

// ============================================================
// API ROUTES — WALLET BALANCE
// ============================================================
app.post("/api/tournaments/balance", authMiddleware, async (req, res) => {
    const { privateKey, network } = req.body;
    const net = NETWORKS[network];
    if (!net) return res.status(400).json({ error: "Invalid network" });
    try {
        const provider = new ethers.JsonRpcProvider(net.rpc);
        const wallet   = new ethers.Wallet(privateKey, provider);
        const usdc     = new ethers.Contract(net.usdc, USDC_ABI, provider);
        const [ethBal, usdcBal, decimals] = await Promise.all([
            provider.getBalance(wallet.address),
            usdc.balanceOf(wallet.address),
            usdc.decimals(),
        ]);
        res.json({
            balance: {
                eth:  ethers.formatEther(ethBal),
                usdc: ethers.formatUnits(usdcBal, decimals),
                address: wallet.address,
            }
        });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

// ============================================================
// API ROUTES — PLAYERS
// ============================================================
app.get("/api/players", authMiddleware, (req, res) => {
    res.json({ players: readJSON(PLAYERS_F) });
});

app.post("/api/players/register", authMiddleware, (req, res) => {
    const { discordId, discordUsername, ethAddress } = req.body;
    if (!discordId || !discordUsername || !ethAddress) {
        return res.status(400).json({ error: "All fields required" });
    }
    if (!ethers.isAddress(ethAddress)) {
        return res.status(400).json({ error: "Invalid ETH address" });
    }
    const players = readJSON(PLAYERS_F);
    const idx     = players.findIndex(p => p.discordId === discordId);
    if (idx >= 0) {
        players[idx] = { ...players[idx], discordUsername, ethAddress, updatedAt: new Date().toISOString() };
        writeJSON(PLAYERS_F, players);
        return res.json({ updated: true });
    }
    players.push({ discordId, discordUsername, ethAddress, createdAt: new Date().toISOString() });
    writeJSON(PLAYERS_F, players);
    res.json({ registered: true });
});

app.get("/api/players/:discordId", authMiddleware, (req, res) => {
    const players = readJSON(PLAYERS_F);
    const player  = players.find(p => p.discordId === req.params.discordId);
    if (!player) return res.status(404).json({ error: "Player not found" });
    res.json({ player });
});

app.delete("/api/players/:discordId", authMiddleware, (req, res) => {
    let players = readJSON(PLAYERS_F);
    players = players.filter(p => p.discordId !== req.params.discordId);
    writeJSON(PLAYERS_F, players);
    res.json({ success: true });
});

// ============================================================
// API ROUTES — TOURNAMENTS
// ============================================================
app.get("/api/tournaments", authMiddleware, (req, res) => {
    res.json({ tournaments: readJSON(TOURNEY_F) });
});

// Save tournament results manually
app.post("/api/tournaments/save", authMiddleware, (req, res) => {
    const { tournamentId, name, results } = req.body;
    // results = [{ rank, discordId, playerName, rewardUsd }]
    if (!tournamentId || !results?.length) {
        return res.status(400).json({ error: "tournamentId and results required" });
    }
    const players    = readJSON(PLAYERS_F);
    const tournaments = readJSON(TOURNEY_F);

    const enriched = results.map(r => {
        const player = players.find(p => p.discordId === r.discordId);
        return {
            ...r,
            rewardUsd:      REWARDS[r.rank - 1] || 0,
            ethAddress:     player?.ethAddress || null,
            paymentStatus:  player?.ethAddress ? "pending" : "no_wallet",
            txHash:         null,
        };
    });

    const tournament = {
        id:          Date.now().toString(),
        tournamentId,
        name:        name || `Tournament ${tournamentId.slice(0, 8)}`,
        results:     enriched,
        status:      "pending",
        createdAt:   new Date().toISOString(),
        paidAt:      null,
        createdBy:   req.admin.username,
    };

    tournaments.unshift(tournament);
    writeJSON(TOURNEY_F, tournaments);
    res.json({ tournament, results: enriched });
});

// ============================================================
// API ROUTES — PROCESS PAYMENTS
// ============================================================
app.post("/api/tournaments/pay", authMiddleware, async (req, res) => {
    const { tournamentDbId, privateKey, network } = req.body;
    const net = NETWORKS[network];
    if (!net) return res.status(400).json({ error: "Invalid network" });

    const tournaments = readJSON(TOURNEY_F);
    const tIdx = tournaments.findIndex(t => t.id === tournamentDbId);
    if (tIdx < 0) return res.status(404).json({ error: "Tournament not found" });

    const tournament = tournaments[tIdx];
    if (tournament.status === "paid") return res.status(400).json({ error: "Already paid" });

    try {
        const provider = new ethers.JsonRpcProvider(net.rpc);
        const wallet   = new ethers.Wallet(privateKey, provider);
        const usdc     = new ethers.Contract(net.usdc, USDC_ABI, wallet);
        const decimals = await usdc.decimals();

        const paymentResults = [];

        for (const result of tournament.results) {
            if (!result.ethAddress || result.paymentStatus === "paid") {
                paymentResults.push({ ...result, status: result.ethAddress ? "skipped" : "no_wallet" });
                continue;
            }
            try {
                const amount = ethers.parseUnits(result.rewardUsd.toString(), decimals);
                const tx     = await usdc.transfer(result.ethAddress, amount);
                await tx.wait();

                result.txHash        = tx.hash;
                result.paymentStatus = "paid";
                result.paidNetwork   = net.name;
                paymentResults.push({ ...result, status: "paid", txHash: tx.hash });
            } catch (e) {
                result.paymentStatus = "failed";
                result.error         = e.message;
                paymentResults.push({ ...result, status: "failed", error: e.message });
            }
        }

        tournament.status  = "paid";
        tournament.paidAt  = new Date().toISOString();
        tournament.network = net.name;
        tournaments[tIdx]  = tournament;
        writeJSON(TOURNEY_F, tournaments);

        // Notify via Discord bot if running
        if (discordClient?.isReady()) {
            notifyPayments(tournament, net.explorer);
        }

        res.json({ success: true, paymentResults });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ============================================================
// DISCORD BOT
// ============================================================
let discordClient = null;
let botRunning    = false;

function notifyPayments(tournament, explorer) {
    try {
        const ch = discordClient.channels.cache.get(process.env.ANNOUNCE_CHANNEL_ID);
        if (!ch) return;
        const paid = tournament.results.filter(r => r.paymentStatus === "paid");
        const embed = new EmbedBuilder()
            .setTitle(`🏆 Tournament Payments Sent!`)
            .setDescription(`**${tournament.name}**\n${paid.length} winners paid on ${tournament.network}`)
            .setColor(0x34d399)
            .addFields(
                paid.slice(0, 5).map(r => ({
                    name:   `#${r.rank} ${r.playerName}`,
                    value:  `$${r.rewardUsd} USDC → [tx](${explorer}${r.txHash})`,
                    inline: true,
                }))
            )
            .setTimestamp();
        ch.send({ embeds: [embed] }).catch(() => {});
    } catch {}
}

app.post("/api/admin/bot/start", authMiddleware, async (req, res) => {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: "Token required" });
    if (botRunning) return res.json({ running: true, message: "Bot already running" });

    try {
        discordClient = new Client({
            intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers],
        });

        discordClient.once("ready", async (c) => {
            console.log(`✅ Discord Bot: ${c.user.tag}`);
            botRunning = true;

            // Register slash commands
            const rest = new REST({ version: "10" }).setToken(token);
            const commands = [
                new SlashCommandBuilder().setName("register").setDescription("Register your ETH wallet").addStringOption(o => o.setName("address").setDescription("Your ETH wallet address (0x...)").setRequired(true)),
                new SlashCommandBuilder().setName("wallet").setDescription("Check your registered wallet"),
                new SlashCommandBuilder().setName("rewards").setDescription("Check your total rewards"),
            ].map(c => c.toJSON());
            await rest.put(Routes.applicationCommands(c.user.id), { body: commands }).catch(() => {});
        });

        discordClient.on("interactionCreate", async (int) => {
            if (!int.isChatInputCommand()) return;
            const players = readJSON(PLAYERS_F);

            if (int.commandName === "register") {
                const address = int.options.getString("address");
                if (!ethers.isAddress(address)) {
                    return int.reply({ content: "❌ Invalid ETH address!", ephemeral: true });
                }
                const players = readJSON(PLAYERS_F);
                const idx = players.findIndex(p => p.discordId === int.user.id);
                if (idx >= 0) {
                    players[idx].ethAddress     = address;
                    players[idx].discordUsername = int.user.username;
                    players[idx].updatedAt      = new Date().toISOString();
                } else {
                    players.push({ discordId: int.user.id, discordUsername: int.user.username, ethAddress: address, createdAt: new Date().toISOString() });
                }
                writeJSON(PLAYERS_F, players);
                await int.reply({ content: `✅ Wallet registered!\n\`${address}\``, ephemeral: true });
            }

            if (int.commandName === "wallet") {
                const player = players.find(p => p.discordId === int.user.id);
                if (!player?.ethAddress) return int.reply({ content: "❌ No wallet registered. Use `/register 0x...`", ephemeral: true });
                await int.reply({ content: `💼 Your wallet:\n\`${player.ethAddress}\``, ephemeral: true });
            }

            if (int.commandName === "rewards") {
                const tournaments = readJSON(TOURNEY_F);
                let total = 0;
                const history = [];
                for (const t of tournaments) {
                    const r = t.results?.find(r => r.discordId === int.user.id);
                    if (r && r.paymentStatus === "paid") {
                        total += r.rewardUsd || 0;
                        history.push(`#${r.rank} in ${t.name} — $${r.rewardUsd}`);
                    }
                }
                const embed = new EmbedBuilder()
                    .setTitle(`💰 ${int.user.username}'s Rewards`)
                    .setDescription(history.length ? history.join("\n") : "No rewards yet")
                    .addFields({ name: "Total Earned", value: `$${total} USDC`, inline: true })
                    .setColor(0x7c3aed);
                await int.reply({ embeds: [embed], ephemeral: true });
            }
        });

        discordClient.on("error", () => { botRunning = false; });
        await discordClient.login(token);

        setTimeout(() => {
            if (botRunning) res.json({ success: true, message: "Bot started!" });
            else res.status(500).json({ error: "Bot failed to start" });
        }, 3000);
    } catch (e) {
        botRunning = false;
        res.status(500).json({ error: e.message });
    }
});

app.post("/api/admin/bot/stop", authMiddleware, (req, res) => {
    if (discordClient) { discordClient.destroy(); discordClient = null; }
    botRunning = false;
    res.json({ success: true });
});

app.get("/api/admin/bot/status", (req, res) => {
    res.json({ running: botRunning });
});

// ============================================================
// SERVE DASHBOARD
// ============================================================
app.get("*", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
