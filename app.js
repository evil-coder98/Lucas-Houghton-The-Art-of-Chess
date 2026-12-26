
import { Chess } from "https://cdn.jsdelivr.net/npm/chess.js@1.4.0/+esm";

/* ========================= CONFIG ========================= */

const CONFIG = {
  engineURL: "https://cdn.jsdelivr.net/npm/stockfish@19.0.2/bin/stockfish-19-asm.js",
  depth: 10,
  multipv: 8,
  timeout: 90000,
  startingRating: 300,
  ratingK: 28
};

const $ = id => document.getElementById(id);

const ui = {
  engineDot: $("engineDot"),
  engineStatus: $("engineStatus"),
  botSub: $("botSub"),
  topCoordinates: $("topCoordinates"),
  board: $("board"),
  bottomCoordinates: $("bottomCoordinates"),
  userSub: $("userSub"),
  statusDot: $("statusDot"),
  gameStatus: $("gameStatus"),
  undo: $("undoButton"),
  flip: $("flipButton"),
  resign: $("resignButton"),
  newGame: $("newGameButton"),
  accuracy: $("accuracy"),
  accuracyValue: $("accuracyValue"),
  difficulty: $("difficulty"),
  playerColor: $("playerColor"),
  start: $("startButton"),
  moveCount: $("moveCount"),
  moveList: $("moveList"),
  averageAccuracy: $("averageAccuracy"),
  espm: $("espm"),
  statisticsDescription: $("statisticsDescription"),
  resultModal: $("resultModal"),
  resultTitle: $("resultTitle"),
  resultDescription: $("resultDescription"),
  resultAccuracy: $("resultAccuracy"),
  resultChange: $("resultChange"),
  resultESPM: $("resultESPM"),
  playAgain: $("playAgainButton")
};

const GLYPHS = {
  w: { k: "♔", q: "♕", r: "♖", b: "♗", n: "♘", p: "♙" },
  b: { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" }
};

/* ========================= STATE ========================= */

let game = new Chess();
let humanColor = "w";
let boardFlipped = false;
let selectedSquare = null;
let selectedMoves = [];
let humanAccuracies = [];

let gameStarted = false;
let gameFinished = false;
let gameBusy = false;

let rating = loadRating();

let worker = null;
let workerURL = null;
let engineReady = false;
let engineStarting = null;
let activeSearch = null;
let waiters = [];

let searchQueue = Promise.resolve();

/* ========================= RATING STORAGE ========================= */

function loadRating() {
  try {
    const saved = Number(localStorage.getItem("chesscore_espm"));
    if (Number.isFinite(saved) && saved >= 0) return Math.floor(saved);
  } catch (error) {
    console.warn("Rating storage unavailable:", error);
  }
  return CONFIG.startingRating;
}

function saveRating() {
  try {
    localStorage.setItem("chesscore_espm", String(rating));
  } catch (error) {
    console.warn("Could not save rating:", error);
  }
}

/* ========================= STATUS ========================= */

function engineStatus(message, state = "loading") {
  ui.engineStatus.textContent = message;
  ui.engineDot.classList.remove("ready", "error");

  if (state === "ready") ui.engineDot.classList.add("ready");
  if (state === "error") ui.engineDot.classList.add("error");
}

function gameStatus(message, state = "ready") {
  ui.gameStatus.textContent = message;
  ui.statusDot.classList.remove("ready", "error");

  if (state === "ready") ui.statusDot.classList.add("ready");
  if (state === "error") ui.statusDot.classList.add("error");
}

function getDepth() {
  const value = Number(ui.difficulty.value);
  return Number.isFinite(value) ? Math.max(1, Math.min(20, value)) : CONFIG.depth;
}

function getAccuracySetting() {
  const value = Number(ui.accuracy.value);
  return Math.max(0, Math.min(100, Number.isFinite(value) ? value : 100));
}

function updateAccuracyLabel() {
  const value = getAccuracySetting();
  ui.accuracyValue.textContent = `${value}%`;
  ui.botSub.textContent = `Configured accuracy: ${value}%`;
}

/* ========================= ENGINE WORKER ========================= */

/*
  Stockfish's ASM.js build is self-contained.
  It does not need a separate .wasm file.
  The Blob worker imports the engine from its CDN URL.
*/

function handleWorkerLine(rawLine) {
  const line = String(rawLine || "").trim();
  if (!line) return;

  if (workerURL) {
    URL.revokeObjectURL(workerURL);
    workerURL = null;
  }

  for (let i = waiters.length - 1; i >= 0; i--) {
    const waiter = waiters[i];

    if (waiter.predicate(line)) {
      waiters.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(line);
    }
  }

  if (activeSearch) {
    if (line.startsWith("info ")) {
      parseInfoLine(line, activeSearch.candidates);
    }

    if (line.startsWith("bestmove ")) {
      const search = activeSearch;
      activeSearch = null;
      clearTimeout(search.timer);

      const bestMove = line.split(/\s+/)[1];

      search.resolve({
        bestMove,
        candidates: [...search.candidates.values()]
          .sort((a, b) => a.rank - b.rank)
      });
    }
  }
}

function rejectWorkerWaiters(error) {
  const pending = [...waiters];
  waiters = [];

  for (const waiter of pending) {
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }
}

function destroyEngine() {
  engineReady = false;
  engineStarting = null;

  if (activeSearch) {
    clearTimeout(activeSearch.timer);
    activeSearch.reject(new Error("Engine stopped."));
    activeSearch = null;
  }

  rejectWorkerWaiters(new Error("Engine stopped."));

  if (worker) {
    worker.terminate();
    worker = null;
  }

  if (workerURL) {
    URL.revokeObjectURL(workerURL);
    workerURL = null;
  }
}

function createWorker() {
  const source = `importScripts(${JSON.stringify(CONFIG.engineURL)});`;

  workerURL = URL.createObjectURL(
    new Blob([source], { type: "text/javascript" })
  );

  worker = new Worker(workerURL);

  worker.onmessage = event => {
    handleWorkerLine(event.data);
  };

  worker.onerror = event => {
    console.error("Stockfish worker error:", event);
    engineStatus("Engine error", "error");
    destroyEngine();
  };
}

function waitForLine(predicate, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const waiter = {
      predicate,
      resolve,
      reject,
      timer: null
    };

    waiter.timer = setTimeout(() => {
      waiters = waiters.filter(item => item !== waiter);
      reject(new Error("Stockfish did not respond in time."));
    }, timeout);

    waiters.push(waiter);
  });
}

async function initializeEngine() {
  if (engineReady) return;
  if (engineStarting) return engineStarting;

  engineStarting = (async () => {
    engineStatus("Loading Stockfish…");
    createWorker();

    const uciReady = waitForLine(line => line === "uciok");
    worker.postMessage("uci");
    await uciReady;

    const ready = waitForLine(line => line === "readyok");
    worker.postMessage("isready");
    await ready;

    engineReady = true;
    engineStatus("Stockfish ready", "ready");
  })();

  try {
    await engineStarting;
  } catch (error) {
    destroyEngine();
    engineStatus("Could not load engine", "error");
    throw error;
  } finally {
    engineStarting = null;
  }
}

/* ========================= ENGINE SEARCH ========================= */

function parseScore(line) {
  const mate = line.match(/\bscore mate (-?\d+)/);
  if (mate) {
    const number = Number(mate[1]);
    return number > 0 ? 100000 - number : -100000 - number;
  }

  const cp = line.match(/\bscore cp (-?\d+)/);
  return cp ? Number(cp[1]) : null;
}

function parseInfoLine(line, candidates) {
  if (/\b(lowerbound|upperbound)\b/.test(line)) return;

  const depthMatch = line.match(/\bdepth (\d+)/);
  const rankMatch = line.match(/\bmultipv (\d+)/);
  const pvMatch = line.match(/\bpv (.+)$/);

  if (!depthMatch || !pvMatch) return;

  const score = parseScore(line);
  if (score === null) return;

  const depth = Number(depthMatch[1]);
  const rank = Number(rankMatch?.[1] || 1);
  const pv = pvMatch[1].trim().split(/\s+/);

  if (!pv[0]) return;

  const previous = candidates.get(rank);

  if (!previous || depth >= previous.depth) {
    candidates.set(rank, {
      rank,
      depth,
      score,
      move: pv[0]
    });
  }
}

function enqueueSearch(fen, depth, multipv = 1, searchMove = null) {
  const task = searchQueue.then(async () => {
    await initializeEngine();

    const ready = waitForLine(line => line === "readyok");
    worker.postMessage(`setoption name MultiPV value ${multipv}`);
    worker.postMessage("isready");
    await ready;

    worker.postMessage(`position fen ${fen}`);

    return new Promise((resolve, reject) => {
      if (activeSearch) {
        reject(new Error("Another engine search is still active."));
        return;
      }

      const candidates = new Map();

      const timer = setTimeout(() => {
        if (activeSearch?.resolve !== resolve) return;

        activeSearch = null;
        destroyEngine();
        reject(new Error("Stockfish search timed out."));
      }, CONFIG.timeout);

      activeSearch = {
        candidates,
        resolve,
        reject,
        timer
      };

      const command = searchMove
        ? `go searchmoves ${searchMove} depth ${depth}`
        : `go depth ${depth}`;

      worker.postMessage(command);
    });
  });

  searchQueue = task.catch(() => {});
  return task;
}

/* ========================= MOVE CONVERSION ========================= */

function uciToMove(uci) {
  if (!uci || uci.length < 4 || uci === "(none)") return null;

  return {
    from: uci.slice(0, 2),
    to: uci.slice(2, 4),
    ...(uci.length > 4 ? { promotion: uci[4] } : {})
  };
}

function moveToUci(move) {
  return move.from + move.to + (move.promotion || "");
}

function legalEngineCandidates(fen, candidates) {
  const testGame = new Chess(fen);
  const legal = testGame.moves({ verbose: true });
  const legalUci = new Set(legal.map(moveToUci));

  return candidates.filter(candidate => legalUci.has(candidate.move));
}

/* ========================= BOT ACCURACY ========================= */

function chooseBotCandidate(candidates) {
  if (!candidates.length) return null;

  const accuracy = getAccuracySetting();

  if (accuracy >= 100) return candidates[0];
  if (accuracy <= 0) return candidates[candidates.length - 1];

  if (Math.random() < accuracy / 100) {
    return candidates[0];
  }

  const alternatives = candidates.slice(1);
  if (!alternatives.length) return candidates[0];

  const weights = alternatives.map((_, index) =>
    Math.exp(-0.55 * index)
  );

  const total = weights.reduce((sum, value) => sum + value, 0);
  let roll = Math.random() * total;

  for (let i = 0; i < alternatives.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return alternatives[i];
  }

  return alternatives[alternatives.length - 1];
}

/* ========================= MOVE ACCURACY ========================= */

/*
  Both searches are made from the position before the human move.
  UCI scores are from the side-to-move's perspective, so the
  best move and played move scores can be compared directly.
*/

async function evaluateHumanMove(beforeFen, move) {
  const depth = getDepth();
  const uci = moveToUci(move);

  const bestResult = await enqueueSearch(beforeFen, depth, 1);
  const playedResult = await enqueueSearch(beforeFen, depth, 1, uci);

  const bestScore = bestResult.candidates[0]?.score;
  const playedScore = playedResult.candidates[0]?.score;

  if (bestScore === undefined || playedScore === undefined) {
    return null;
  }

  const loss = Math.max(0, bestScore - playedScore);

  return Math.max(0, Math.min(100, 100 * Math.exp(-loss / 350)));
}

/* ========================= BOARD RENDERING ========================= */

function lastMoveSquares() {
  const history = game.history({ verbose: true });
  if (!history.length) return [];
  const move = history[history.length - 1];
  return [move.from, move.to];
}

function squareAt(row, col) {
  return "abcdefgh"[col] + String(8 - row);
}

function renderCoordinates() {
  const files = boardFlipped ? "hgfedcba" : "abcdefgh";
  const markup = [...files].map(file => `<span>${file}</span>`).join("");

  ui.topCoordinates.innerHTML = markup;
  ui.bottomCoordinates.innerHTML = markup;
}

function renderBoard() {
  const position = game.board();
  const squares = document.createDocumentFragment();
  const previousMove = lastMoveSquares();

  for (let displayRow = 0; displayRow < 8; displayRow++) {
    for (let displayCol = 0; displayCol < 8; displayCol++) {
      const row = boardFlipped ? 7 - displayRow : displayRow;
      const col = boardFlipped ? 7 - displayCol : displayCol;
      const name = squareAt(row, col);
      const piece = position[row][col];

      const button = document.createElement("button");
      button.type = "button";
      button.className = "square";
      button.dataset.square = name;
      button.setAttribute("aria-label", name);

      button.classList.add(
        (row + col) % 2 === 0 ? "light" : "dark"
      );

      if (name === selectedSquare) {
        button.classList.add("selected");
      }

      if (previousMove.includes(name)) {
        button.classList.add("last-move");
      }

      const target = selectedMoves.find(move => move.to === name);

      if (target) {
        button.classList.add(
          target.captured || target.flags.includes("e")
            ? "capture-target"
            : "legal-target"
        );
      }

      if (piece) {
        const span = document.createElement("span");
        span.className = `piece ${piece.color === "w" ? "white" : "black"}`;
        span.textContent = GLYPHS[piece.color][piece.type];
        button.appendChild(span);
      }

      button.addEventListener("click", () => handleSquareClick(name));
      squares.appendChild(button);
    }
  }

  ui.board.replaceChildren(squares);
  renderCoordinates();
  renderMoveList();
  updateStatistics();
}

/* ========================= MOVE HISTORY ========================= */

function renderMoveList() {
  const history = game.history();
  ui.moveCount.textContent = `${history.length} ply`;

  if (!history.length) {
    ui.moveList.innerHTML =
      `<div style="grid-column:1/-1;color:#8993a5;padding:12px 5px">
        No moves yet.
      </div>`;
    return;
  }

  const rows = [];

  for (let i = 0; i < history.length; i += 2) {
    const number = Math.floor(i / 2) + 1;
    rows.push(`
      <div class="move-number">${number}.</div>
      <div>${history[i]}</div>
      <div>${history[i + 1] || ""}</div>
    `);
  }

  ui.moveList.innerHTML = rows.join("");
  ui.moveList.scrollTop = ui.moveList.scrollHeight;
}

/* ========================= STATISTICS ========================= */

function updateStatistics() {
  ui.espm.textContent = rating.toLocaleString();

  if (humanAccuracies.length) {
    const average = humanAccuracies.reduce((a, b) => a + b, 0) /
      humanAccuracies.length;

    ui.averageAccuracy.textContent = `${average.toFixed(1)}%`;
  } else {
    ui.averageAccuracy.textContent = "—";
  }

  ui.statisticsDescription.textContent =
    "ESPM is a custom rating, not official Elo.";
}

/* ========================= GAME STATE ========================= */

function checkGameOver() {
  if (gameFinished || !game.isGameOver()) return false;

  if (game.isCheckmate()) {
    finishGame(
      game.turn() === humanColor ? "loss" : "win",
      "Checkmate"
    );
  } else if (game.isStalemate()) {
    finishGame("draw", "Stalemate");
  } else if (game.isThreefoldRepetition()) {
    finishGame("draw", "Threefold repetition");
  } else if (game.isInsufficientMaterial()) {
    finishGame("draw", "Insufficient material");
  } else {
    finishGame("draw", "Draw");
  }

  return true;
}

function updateGameStatus() {
  if (gameFinished) return;

  if (checkGameOver()) return;

  if (game.isCheck()) {
    gameStatus(
      game.turn() === humanColor
        ? "You are in check."
        : "Stockfish is in check."
    );
    return;
  }

  gameStatus(
    game.turn() === humanColor
      ? "Your turn. Select a piece."
      : "Stockfish is thinking…"
  );
}

/* ========================= HUMAN INPUT ========================= */

function handleSquareClick(square) {
  if (!gameStarted || gameFinished || gameBusy) return;
  if (game.turn() !== humanColor) return;

  const piece = game.get(square);

  if (selectedSquare) {
    const target = selectedMoves.find(move => move.to === square);

    if (target) {
      playHumanMove(selectedSquare, square, target);
      return;
    }
  }

  if (piece && piece.color === humanColor) {
    selectedSquare = square;
    selectedMoves = game.moves({
      square,
      verbose: true
    });
  } else {
    selectedSquare = null;
    selectedMoves = [];
  }

  renderBoard();
}

async function playHumanMove(from, to, target) {
  const beforeFen = game.fen();

  let promotion;

  if (target.flags.includes("p")) {
    promotion = prompt(
      "Promote to: q (queen), r (rook), b (bishop), n (knight)",
      "q"
    );

    promotion = String(promotion || "q").toLowerCase();

    if (!["q", "r", "b", "n"].includes(promotion)) {
      promotion = "q";
    }
  }

  let move;

  try {
    move = game.move({
      from,
      to,
      ...(promotion ? { promotion } : {})
    });
  } catch (error) {
    console.error(error);
    return;
  }

  if (!move) return;

  selectedSquare = null;
  selectedMoves = [];
  gameBusy = true;

  renderBoard();
  gameStatus("Evaluating your move…");

  try {
    const accuracy = await evaluateHumanMove(beforeFen, move);

    if (accuracy !== null) {
      humanAccuracies.push(accuracy);
    }

    renderBoard();

    if (!checkGameOver()) {
      await playBotMove();
    }
  } catch (error) {
    console.error("Move evaluation failed:", error);
    gameStatus("Analysis failed. Check the connection and try again.", "error");
  } finally {
    gameBusy = false;
    if (!gameFinished) updateGameStatus();
  }
}

/* ========================= BOT TURN ========================= */

async function playBotMove() {
  if (gameFinished || game.isGameOver()) return;
  if (game.turn() === humanColor) return;

  gameStatus("Stockfish is thinking…");

  const fen = game.fen();
  const result = await enqueueSearch(
    fen,
    getDepth(),
    CONFIG.multipv
  );

  if (gameFinished) return;

  const legalCandidates = legalEngineCandidates(
    fen,
    result.candidates
  );

  let chosen = chooseBotCandidate(legalCandidates);

  if (!chosen && result.bestMove) {
    const fallback = uciToMove(result.bestMove);
    const legal = game.moves({ verbose: true });

    if (fallback) {
      chosen = legal.find(move =>
        move.from === fallback.from &&
        move.to === fallback.to &&
        (move.promotion || "") === (fallback.promotion || "")
      );
    }
  }

  if (!chosen) {
    throw new Error("Stockfish did not return a legal move.");
  }

  const moveData = uciToMove(chosen.move || moveToUci(chosen));

  if (!moveData) {
    throw new Error("Stockfish returned an invalid move.");
  }

  const played = game.move(moveData);

  if (!played) {
    throw new Error("Stockfish move was rejected by chess.js.");
  }

  selectedSquare = null;
  selectedMoves = [];

  renderBoard();
  updateGameStatus();
}

/* ========================= START GAME ========================= */

async function startGame() {
  if (gameBusy) return;

  game = new Chess();

  humanColor = ui.playerColor.value === "black" ? "b" : "w";
  boardFlipped = humanColor === "b";

  selectedSquare = null;
  selectedMoves = [];
  humanAccuracies = [];

  gameStarted = true;
  gameFinished = false;
  gameBusy = true;

  ui.resultModal.classList.add("hidden");

  ui.userSub.textContent =
    humanColor === "w" ? "Playing White" : "Playing Black";

  updateAccuracyLabel();
  renderBoard();
  gameStatus("Connecting to Stockfish…");
  engineStatus("Starting engine…");

  try {
    await initializeEngine();

    if (humanColor === "b") {
      await playBotMove();
    }

    if (!gameFinished) updateGameStatus();
  } catch (error) {
    console.error("Game start failed:", error);
    gameStatus("Engine failed to start. Reload and try again.", "error");
    engineStatus("Engine unavailable", "error");
  } finally {
    gameBusy = false;
  }
}

/* ========================= UNDO ========================= */

function undoMove() {
  if (!gameStarted || gameBusy || gameFinished) return;

  const history = game.history({ verbose: true });
  if (!history.length) return;

  const removeCount = Math.min(2, history.length);

  for (let i = 0; i < removeCount; i++) {
    const undone = game.undo();

    if (undone && undone.color === humanColor) {
      humanAccuracies.pop();
    }
  }

  selectedSquare = null;
  selectedMoves = [];

  renderBoard();
  updateGameStatus();
}

/* ========================= FLIP BOARD ========================= */

function flipBoard() {
  boardFlipped = !boardFlipped;
  renderBoard();
}

/* ========================= RATING ========================= */

function estimatedOpponentStrength() {
  return 300 + getDepth() * 35 + getAccuracySetting() * 1.5;
}

function updateRating(result, averageAccuracy) {
  const score = result === "win" ? 1 : result === "draw" ? 0.5 : 0;
  const opponent = estimatedOpponentStrength();

  const expected = 1 / (
    1 + Math.pow(10, (opponent - rating) / 400)
  );

  const accuracyAdjustment =
    averageAccuracy > 0
      ? (averageAccuracy - 50) * 0.08
      : 0;

  const before = rating;

  const change = Math.round(
    CONFIG.ratingK * (score - expected) + accuracyAdjustment
  );

  rating = Math.max(0, rating + change);
  saveRating();

  return rating - before;
}

/* ========================= GAME FINISH ========================= */

function finishGame(result, reason) {
  if (gameFinished) return;

  gameFinished = true;
  gameBusy = false;

  const average = humanAccuracies.length
    ? humanAccuracies.reduce((a, b) => a + b, 0) /
      humanAccuracies.length
    : 0;

  const change = updateRating(result, average);

  const titles = {
    win: "Victory",
    loss: "Defeat",
    draw: "Draw"
  };

  ui.resultTitle.textContent = titles[result];
  ui.resultDescription.textContent = reason;
  ui.resultAccuracy.textContent =
    humanAccuracies.length ? `${average.toFixed(1)}%` : "—";

  ui.resultChange.textContent =
    `${change >= 0 ? "+" : ""}${change}`;

  ui.resultESPM.textContent = rating.toLocaleString();

  ui.resultModal.classList.remove("hidden");

  updateStatistics();
  gameStatus(`${titles[result]} — ${reason}`);
}

function resignGame() {
  if (!gameStarted || gameFinished || gameBusy) return;

  if (confirm("Are you sure you want to resign?")) {
    finishGame("loss", "Resignation");
  }
}

/* ========================= EVENTS ========================= */

ui.accuracy.addEventListener("input", updateAccuracyLabel);
ui.start.addEventListener("click", startGame);
ui.newGame.addEventListener("click", startGame);
ui.playAgain.addEventListener("click", startGame);
ui.undo.addEventListener("click", undoMove);
ui.flip.addEventListener("click", flipBoard);
ui.resign.addEventListener("click", resignGame);

/* ========================= INITIAL PAGE ========================= */

updateAccuracyLabel();
updateStatistics();
renderBoard();

engineStatus("Engine not started");
gameStatus("Choose your settings and start a game.");
