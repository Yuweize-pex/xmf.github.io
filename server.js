const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);
app.use(express.static(__dirname));

// ---------- 加载词库 ----------
let wordsPool = [];
const wordsFilePath = path.join(__dirname, 'words.txt');

function loadWordPool() {
    if (fs.existsSync(wordsFilePath)) {
        const content = fs.readFileSync(wordsFilePath, 'utf-8');
        wordsPool = content.split(/\r?\n/).filter(line => line.trim().length > 0);
        console.log(`✅ 从 words.txt 加载了 ${wordsPool.length} 个词`);
    } else {
        // 内置备用词库（确保程序不报错）
        wordsPool = ['熊猫', '大象', '长颈鹿', '狮子', '老虎', '苹果', '香蕉', '电脑', '手机', '太阳'];
        console.log(`⚠️ 未找到 words.txt，使用内置 ${wordsPool.length} 个词。请在项目目录创建 words.txt 获得更多词。`);
    }
}
loadWordPool();

function saveWordPool() {
    fs.writeFileSync(wordsFilePath, wordsPool.join('\n'), 'utf-8');
}

function getRandomWord() {
    return wordsPool[Math.floor(Math.random() * wordsPool.length)];
}

// ---------- 房间数据结构 ----------
const rooms = {};

io.on('connection', (socket) => {
    console.log(`🔗 新连接: ${socket.id}`);

    // 玩家加入房间
    socket.on('joinRoom', ({ roomId, nickname }) => {
        socket.join(roomId);
        socket.roomId = roomId;
        socket.nickname = nickname;

        if (!rooms[roomId]) {
            // 新房，第一个加入的是房主
            rooms[roomId] = {
                creatorId: socket.id,
                players: [],
                currentDrawerIndex: 0,
                currentWord: null,
                roundActive: false,
                timer: null,
                timeLeft: 60,
                guessedThisRound: [],
                gameOver: false,
                settings: {
                    roundTime: 60,
                    guessScore: 10,
                    drawerScorePerGuess: 5,
                    winScore: 50
                }
            };
        }

        const room = rooms[roomId];

        // 避免重复添加
        const existingIndex = room.players.findIndex(p => p.id === socket.id);
        if (existingIndex !== -1) room.players.splice(existingIndex, 1);
        room.players.push({ id: socket.id, nickname, score: 0 });

        // 广播玩家列表
        broadcastRoomPlayers(roomId);

        // 告知客户端是否为房主及当前设置
        socket.emit('roomInfo', {
            isCreator: (room.creatorId === socket.id),
            settings: room.settings
        });
        socket.emit('wordList', wordsPool); // 发送词库列表（用于显示）
    });

    // 广播玩家列表（同时检查胜利条件）
    function broadcastRoomPlayers(roomId) {
        const room = rooms[roomId];
        if (!room) return;
        const playersInfo = room.players.map(p => ({
            id: p.id,
            nickname: p.nickname,
            score: p.score,
            isCreator: (p.id === room.creatorId)
        }));
        io.to(roomId).emit('roomPlayers', playersInfo);

        // 检查胜利条件（仅当没有活动回合时触发，避免游戏进行中忽然弹胜利）
        if (!room.roundActive && !room.gameOver) {
            for (let p of room.players) {
                if (p.score >= room.settings.winScore) {
                    room.gameOver = true;
                    io.to(roomId).emit('gameOver', {
                        winner: p.nickname,
                        finalScores: room.players.map(p => ({ nickname: p.nickname, score: p.score }))
                    });
                    if (room.timer) clearInterval(room.timer);
                    break;
                }
            }
        }
    }

    // ---------- 房主功能 ----------
    // 更新游戏设置
    socket.on('updateSettings', (newSettings) => {
        const room = rooms[socket.roomId];
        if (room && room.creatorId === socket.id) {
            room.settings = { ...room.settings, ...newSettings };
            io.to(socket.roomId).emit('settingsUpdated', room.settings);
            socket.emit('gameMessage', '⚙️ 游戏设置已更新');
        }
    });

    // 添加新词
    socket.on('addWord', (word) => {
        const room = rooms[socket.roomId];
        if (room && room.creatorId === socket.id && word && !wordsPool.includes(word)) {
            wordsPool.push(word);
            saveWordPool();
            io.to(socket.roomId).emit('wordList', wordsPool);
            socket.emit('gameMessage', `📖 已添加新词: ${word}`);
        }
    });

    // 强制换词（当前回合）
    socket.on('forceChangeWord', () => {
        const room = rooms[socket.roomId];
        if (room && room.creatorId === socket.id && room.roundActive) {
            room.currentWord = getRandomWord();
            const drawer = room.players[room.currentDrawerIndex];
            if (drawer) io.to(drawer.id).emit('yourWord', room.currentWord);
            io.to(socket.roomId).emit('gameMessage', `🔄 房主换词啦！新词已发给绘画者`);
        }
    });

    // 踢出玩家
    socket.on('kickPlayer', (targetId) => {
        const room = rooms[socket.roomId];
        if (room && room.creatorId === socket.id && targetId !== socket.id) {
            const targetSocket = io.sockets.sockets.get(targetId);
            if (targetSocket) {
                targetSocket.leave(socket.roomId);
                targetSocket.emit('kicked', '你被房主踢出房间');
                targetSocket.disconnect(true);
            }
            room.players = room.players.filter(p => p.id !== targetId);
            if (room.currentDrawerIndex >= room.players.length) room.currentDrawerIndex = 0;
            broadcastRoomPlayers(socket.roomId);
            if (room.roundActive && room.players.length < 2) {
                clearInterval(room.timer);
                room.roundActive = false;
                io.to(socket.roomId).emit('roundEnd', { reason: '人数不足', word: room.currentWord });
            }
        }
    });

    // 房主开始游戏
    socket.on('startGame', (roomId) => {
        const room = rooms[roomId];
        if (room && room.creatorId === socket.id && !room.gameOver) {
            if (room.players.length < 2) {
                socket.emit('gameMessage', '⚠️ 至少需要2名玩家才能开始游戏');
                return;
            }
            if (room.roundActive) return;
            startNewRound(roomId);
        } else {
            socket.emit('gameMessage', '只有房主可以开始游戏');
        }
    });

    // 开始新的一轮
    function startNewRound(roomId) {
        const room = rooms[roomId];
        if (!room) return;
        if (room.timer) clearInterval(room.timer);
        if (room.players.length < 2) return;

        room.gameOver = false;
        room.roundActive = true;
        room.currentWord = getRandomWord();
        room.guessedThisRound = [];
        room.timeLeft = room.settings.roundTime;

        // 轮换绘画者
        if (room.currentDrawerIndex >= room.players.length) room.currentDrawerIndex = 0;
        const drawer = room.players[room.currentDrawerIndex];
        if (!drawer) return;

        io.to(roomId).emit('roundStart', {
            drawerNickname: drawer.nickname,
            timeLimit: room.timeLeft
        });
        io.to(drawer.id).emit('yourWord', room.currentWord);
        // 其他人隐藏词
        socket.to(roomId).emit('yourWord', '???');

        // 倒计时
        room.timer = setInterval(() => {
            if (!rooms[roomId]) return;
            const r = rooms[roomId];
            if (!r.roundActive) return;
            r.timeLeft--;
            io.to(roomId).emit('timerUpdate', r.timeLeft);
            if (r.timeLeft <= 0) {
                clearInterval(r.timer);
                r.roundActive = false;
                io.to(roomId).emit('roundEnd', { reason: '⏰ 时间到', word: r.currentWord });
                r.currentDrawerIndex = (r.currentDrawerIndex + 1) % r.players.length;
                // 5秒后自动下一轮（如果没有游戏结束标志）
                setTimeout(() => {
                    const stillRoom = rooms[roomId];
                    if (stillRoom && stillRoom.players.length >= 2 && !stillRoom.gameOver) {
                        startNewRound(roomId);
                    }
                }, 5000);
            }
        }, 1000);
    }

    // ---------- 绘画同步 ----------
    socket.on('draw', (data) => {
        if (socket.roomId) {
            socket.to(socket.roomId).emit('draw', data);
        }
    });

    // ---------- 聊天与猜词 ----------
    socket.on('chatMessage', (msg) => {
        const roomId = socket.roomId;
        const room = rooms[roomId];
        if (!room || !room.roundActive) {
            socket.emit('gameMessage', '⛔ 游戏未开始，请等待房主开始');
            return;
        }

        const drawer = room.players[room.currentDrawerIndex];
        if (drawer.id === socket.id) {
            socket.emit('gameMessage', '🎨 你是绘画者，不能猜词');
            return;
        }
        if (room.guessedThisRound.includes(socket.id)) {
            socket.emit('gameMessage', '✅ 你已经猜对了，等待下一轮');
            return;
        }

        const guess = msg.trim().toLowerCase();
        const answer = room.currentWord.toLowerCase();
        if (guess === answer) {
            // 猜中处理
            room.guessedThisRound.push(socket.id);
            const player = room.players.find(p => p.id === socket.id);
            if (player) player.score += room.settings.guessScore;
            const drawerPlayer = room.players.find(p => p.id === drawer.id);
            if (drawerPlayer) drawerPlayer.score += room.settings.drawerScorePerGuess;

            io.to(roomId).emit('gameMessage', `🎉 ${player.nickname} 猜中了！答案是“${room.currentWord}”。+${room.settings.guessScore}分，绘画者 +${room.settings.drawerScorePerGuess}分`);
            broadcastRoomPlayers(roomId);

            // 检查是否所有非绘画者都猜中了
            const otherPlayers = room.players.filter(p => p.id !== drawer.id);
            if (room.guessedThisRound.length === otherPlayers.length) {
                clearInterval(room.timer);
                room.roundActive = false;
                io.to(roomId).emit('roundEnd', { reason: '🎯 全员猜中', word: room.currentWord });
                room.currentDrawerIndex = (room.currentDrawerIndex + 1) % room.players.length;
                setTimeout(() => {
                    const stillRoom = rooms[roomId];
                    if (stillRoom && stillRoom.players.length >= 2 && !stillRoom.gameOver) {
                        startNewRound(roomId);
                    }
                }, 5000);
            }
        } else {
            // 普通聊天
            io.to(roomId).emit('chatMessage', { nickname: socket.nickname, msg });
        }
    });

    // ---------- 断开连接 ----------
    socket.on('disconnect', () => {
        const roomId = socket.roomId;
        if (roomId && rooms[roomId]) {
            const room = rooms[roomId];
            room.players = room.players.filter(p => p.id !== socket.id);
            if (room.players.length === 0) {
                if (room.timer) clearInterval(room.timer);
                delete rooms[roomId];
            } else {
                broadcastRoomPlayers(roomId);
                // 如果房主离开，转移房主
                if (room.creatorId === socket.id) {
                    room.creatorId = room.players[0].id;
                    broadcastRoomPlayers(roomId);
                    io.to(roomId).emit('gameMessage', `👑 房主离开，新房东：${room.players[0].nickname}`);
                }
                // 如果绘画者离开，结束当前回合
                if (room.roundActive && room.players[room.currentDrawerIndex]?.id === socket.id) {
                    clearInterval(room.timer);
                    room.roundActive = false;
                    io.to(roomId).emit('roundEnd', { reason: '🚪 绘画者离开', word: room.currentWord });
                    room.currentDrawerIndex = room.currentDrawerIndex % room.players.length;
                    if (room.players.length >= 2 && !room.gameOver) {
                        setTimeout(() => startNewRound(roomId), 5000);
                    }
                }
            }
        }
        console.log(`❌ 断开: ${socket.id}`);
    });
});

const PORT = 3000;
server.listen(PORT, () => {
    console.log(`🚀 服务器运行在 http://localhost:${PORT}`);
});