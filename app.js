
import { Chess } from "https://cdn.jsdelivr.net/npm/chess.js@1.4.0/+esm";

/* =========================================================
   CHESSCORE CONFIGURATION
========================================================= */

const CONFIG = {
  engineVersion: "19.0.1",
  engineDepth: 10,
  maximumCandidates: 8,
  searchTimeout: 90000,
  startingESPM: 300,
  ratingK: 28,
  accuracyLossScale: 350
};

const ENGINE_JS =
  `https://cdn.jsdelivr.net/npm/stockfish@${CONFIG.engineVersion}/bin/stockfish-19-lite-single.js`;

const ENGINE_WASM =
  `https://cdn.jsdelivr.net/npm/stockfish-19-lite-wasm@${CONFIG.engineVersion}/stockfish-19-lite-single.wasm.min.js`;

const PIECES = {
  w: {
    k: "♔", q: "♕", r: "♖",
    b: "♗", n: "♘", p: "♙"
  },
  b: {
    k: "♚", q: "♛", r: "♜",
    b: "♝", n: "♞", p: "♟"
  }
};

const $ = id => document.getElementById(id);

const elements = {
  engineDot: $("engineDot"),
  engineStatus: $("engineStatus"),
  botSub: $("botSub"),
  topCoordinates: $("topCoordinates"),
  board: $("board"),
  bottomCoordinates: $("bottomCoordinates"),
  userSub: $("userSub"),
  statusDot: $("statusDot"),
  gameStatus: $("gameStatus"),
  undoButton: $("undoButton"),
  flipButton: $("flipButton"),
  resignButton: $("resignButton"),
  newGameButton: $("newGameButton"),
  accuracy: $("accuracy"),
  accuracyValue: $("accuracyValue"),
  difficulty: $("difficulty"),
  playerColor: $("playerColor"),
  startButton: $("startButton"),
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
  playAgainButton: $("playAgainButton")
};

/* =========================================================
   GAME STATE
========================================================= */

let game = new Chess();

let humanColor = "w";
let boardFlipped = false;
let selectedSquare = null;
let legalMoves = [];

let userAccuracies = [];
let gameFinished = false;
let gameBusy = false;
let ratingUpdated = false;

let engineWorker = null;
let engineReady = false;
let engineStarting = null;
let engineQueue = Promise.resolve();

let espm = loadESPM();

/* =========================================================
   ESPM STORAGE
========================================================= */

function loadESPM() {
  try {
    const value = Number(localStorage.getItem("chesscore_espm"));

    if (Number.isFinite(value) && value >= 0) {
      return Math.floor(value);
    }
  } catch (error) {
    console.warn("Could not read saved ESPM:", error);
  }

  return CONFIG.startingESPM;
}

function saveESPM() {
  try {
    localStorage.setItem("chesscore_espm", String(espm));
  } catch (error) {
    console.warn("Could not save ESPM:", error);
  }
}

function updateStatistics() {
  elements.espm.textContent = espm.toLocaleString();

  const average = userAccuracies.length
    ? userAccuracies.reduce((a, b) => a + b, 0) /
      userAccuracies.length
    : null;

  elements.averageAccuracy.textContent =
    average === null ? "—" : `${average.toFixed(1)}%`;

  elements.moveCount.textContent =
    `${game.history().length} ply`;

  if (elements.statisticsDescription) {
    elements.statisticsDescription.textContent =
      "ESPM is a custom performance rating, not official Elo.";
  }
}

/* =========================================================
   ENGINE WORKER
========================================================= */

function setEngineStatus(message, state = "loading") {
  elements.engineStatus.textContent = message;

  elements.engineDot.classList.remove("ready", "error");

  if (state === "ready") {
    elements.engineDot.classList.add("ready");
  } else if (state === "error") {
    elements.engineDot.classList.add("error");
  }
}

function createEngineWorker() {
  /*
    A Blob worker is used because browsers generally restrict
    classic Worker() URLs to the page's own origin.

    The WASM helper is imported first, followed by Stockfish.
    Both files are hosted by jsDelivr.
  */

  const bootstrap = `
    importScripts(${JSON.stringify(ENGINE_WASM)});
    importScripts(${JSON.stringify(ENGINE_JS)});
  `;

  const blob = new Blob([bootstrap], {
    type: "text/javascript"
  });

  const workerURL = URL.createObjectURL(blob);

  const worker = new Worker(workerURL);

  URL.revokeObjectURL(workerURL);

  return worker;
}

function waitForEngineLine(predicate, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      engineListeners.delete(listener);
      reject(new Error("Stockfish timed out."));
    }, timeout);

    const listener = line => {
      if (!predicate(line)) return;

      clearTimeout(timer);
      engineListeners.delete(listener);
      resolve(line);
    };

    engineListeners.add(listener);
  });
}

const engineListeners = new Set();

function engineMessage(event) {
  const line = String(event.data || "").trim();

  if (!line) return;

  for (const listener of [...engineListeners]) {
    try {
      listener(line);
    } catch (error) {
      console.error(error);
    }
  }
}

async function initializeEngine() {
  if (engineReady) return;

  if (engineStarting) {
    return engineStarting;
  }

  engineStarting = (async () => {
    setEngineStatus("Loading Stockfish…");

    engineWorker = createEngineWorker();
    engineWorker.onmessage = engineMessage;

    engineWorker.onerror = error => {
      console.error("Stockfish worker error:", error);
      setEngineStatus("Engine error", "error");
    };

    engineWorker.postMessage("uci");

    await waitForEngineLine(line => line === "uciok");

    engineWorker.postMessage("setoption name Threads value 1");
    engineWorker.postMessage("setoption name Hash value 64");

    engineWorker.postMessage("isready");

    await waitForEngineLine(line => line === "readyok");

    engineReady = true;
    setEngineStatus("Stockfish ready", "ready");
  })();

  try {
    await engineStarting;
  } catch (error) {
    engineReady = false;
    setEngineStatus("Engine failed to load", "error");
    throw error;
  } finally {
    engineStarting = null;
  }
}

/* =========================================================
   SERIALIZED ENGINE SEARCHES
========================================================= */

function parseEngineScore(line) {
  const mateMatch = line.match(/\bscore mate (-?\d+)/);

  if (mateMatch) {
    const mate = Number(mateMatch[1]);

    return mate > 0
      ? 100000 - mate
      : -100000 - mate;
  }

  const cpMatch = line.match(/\bscore cp (-?\d+)/);

  return cpMatch ? Number(cpMatch[1]) : null;
}

function parseEngineInfo(line, candidates) {
  if (!line.startsWith("info ")) return;

  const depthMatch = line.match(/\bdepth (\d+)/);
  const pvMatch = line.match(/\bpv (.+)$/);
  const multipvMatch = line.match(/\bmultipv (\d+)/);

  if (!depthMatch || !pvMatch) return;

  const depth = Number(depthMatch[1]);
  const rank = Number(multipvMatch?.[1] || 1);
  const score = parseEngineScore(line);
  const pv = pvMatch[1].trim().split(/\s+/);

  if (!pv.length || score === null) return;

  const existing = candidates.get(rank);

  if (!existing || depth >= existing.depth) {
    candidates.set(rank, {
      rank,
      depth,
      score,
      pv,
      move: pv[0]
    });
  }
}

function uciToMove(uci) {
  if (!uci || uci.length < 4) return null;

  return {
    from: uci.slice(0, 2),
    to: uci.slice(2, 4),
    promotion: uci[4]
  };
}

async function engineSearch(fen, depth, multipv = 1, searchMove = null) {
  await initializeEngine();

  /*
    Every search waits for the previous search to finish.
    This prevents bestmove responses from being assigned
    to the wrong request.
  */

  const previous = engineQueue;

  let release;

  engineQueue = new Promise(resolve => {
    release = resolve;
  });

  await previous;

  try {
    const candidates = new Map();

    engineWorker.postMessage(
      `setoption name MultiPV value ${multipv}`
    );

    engineWorker.postMessage("isready");

    await waitForEngineLine(line => line === "readyok");

    engineWorker.postMessage(`position fen ${fen}`);

    const searchMoves = searchMove
      ? ` searchmoves ${searchMove}`
      : "";

    engineWorker.postMessage(
      `go depth ${depth}${searchMoves}`
    );

    const bestMoveLine = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        engineListeners.delete(infoListener);
        engineListeners.delete(bestMoveListener);

        engineWorker.postMessage("stop");

        reject(new Error("Stockfish search timed out."));
      }, CONFIG.searchTimeout);

      const infoListener = line => {
        parseEngineInfo(line, candidates);
      };

      const bestMoveListener = line => {
        if (!line.startsWith("bestmove ")) return;

        clearTimeout(timeout);
        engineListeners.delete(infoListener);
        engineListeners.delete(bestMoveListener);

        resolve(line);
      };

      engineListeners.add(infoListener);
      engineListeners.add(bestMoveListener);
    });

    const bestMove = bestMoveLine
      .split(/\s+/)[1];

    const ranked = [...candidates.values()]
      .sort((a, b) => a.rank - b.rank);

    if (!ranked.length && bestMove && bestMove !== "(none)") {
      throw new Error("Stockfish returned no analysis candidates.");
    }

    return {
      bestMove,
      candidates: ranked,
      score: ranked[0]?.score ?? null
    };
  } finally {
    release();
  }
}

/* =========================================================
   BOT ACCURACY SELECTION
========================================================= */

function getBotAccuracy() {
  return Math.max(
    0,
    Math.min(100, Number(elements.accuracy.value) || 0)
  );
}

function chooseBotMove(candidates) {
  if (!candidates.length) return null;

  const accuracy = getBotAccuracy();

  // 100% always selects the best-ranked candidate.
  if (accuracy >= 100) {
    return candidates[0];
  }

  // 0% always selects the lowest-ranked candidate.
  if (accuracy <= 0) {
    return candidates[candidates.length - 1];
  }

  // Accuracy determines the chance of selecting the best move.
  if (Math.random() < accuracy / 100) {
    return candidates[0];
  }

  // Otherwise, weaker candidates are sampled by rank.
  const alternatives = candidates.slice(1);

  if (!alternatives.length) {
    return candidates[0];
  }

  const weights = alternatives.map((candidate, index) =>
    Math.exp(-0.55 * index)
  );

  const total = weights.reduce((sum, weight) => sum + weight, 0);

  let roll = Math.random() * total;

  for (let i = 0; i < alternatives.length; i++) {
    roll -= weights[i];

    if (roll <= 0) {
      return alternatives[i];
    }
  }

  return alternatives[alternatives.length - 1];
}

/* =========================================================
   MOVE ACCURACY ANALYSIS
========================================================= */

function uciFromMove(move) {
  return (
    move.from +
    move.to +
    (move.promotion || "")
  );
}

function scoreLoss(bestScore, playedScore) {
  if (bestScore === null || playedScore === null) {
    return null;
  }

  return Math.max(0, bestScore - playedScore);
}

function calculateMoveAccuracy(loss) {
  if (loss === null) return null;

  const accuracy = 100 * Math.exp(
    -loss / CONFIG.accuracyLossScale
  );

  return Math.max(0, Math.min(100, accuracy));
}

async function evaluateHumanMove(beforeFen, move) {
  const depth = getDepth();
  const uci = uciFromMove(move);

  const bestAnalysis = await engineSearch(
    beforeFen,
    depth,
    1
  );

  const playedAnalysis = await engineSearch(
    beforeFen,
    depth,
    1,
    uci
  );

  const loss = scoreLoss(
    bestAnalysis.score,
    playedAnalysis.score
  );

  return calculateMoveAccuracy(loss);
}

/* =========================================================
   SETTINGS
========================================================= */

function getDepth() {
  const selected = Number(elements.difficulty.value);

  return Math.max(
    1,
    Math.min(20, Number.isFinite(selected)
      ? selected
      : CONFIG.engineDepth)
  );
}

function updateAccuracyLabel() {
  const accuracy = getBotAccuracy();

  elements.accuracyValue.textContent = `${accuracy}%`;

  elements.botSub.textContent =
    `Configured accuracy: ${accuracy}%`;
}

elements.accuracy.addEventListener(
  "input",
  updateAccuracyLabel
);

/* =========================================================
   BOARD RENDERING
========================================================= */

function squareName(row, col) {
  return "abcdefgh"[col] + String(8 - row);
}

function getLastMove() {
  const history = game.history({ verbose: true });

  return history.length
    ? history[history.length - 1]
    : null;
}

function renderCoordinates() {
  const files = boardFlipped
    ? "hgfedcba"
    : "abcdefgh";

  const coordinates = [...files]
    .map(file => `<span>${file}</span>`)
    .join("");

  elements.topCoordinates.innerHTML = coordinates;
  elements.bottomCoordinates.innerHTML = coordinates;
}

function renderBoard() {
  const board = game.board();

  const rows = boardFlipped
    ? [...board].reverse().map(row => [...row].reverse())
    : board;

  const lastMove = getLastMove();

  const lastSquares = lastMove
    ? [lastMove.from, lastMove.to]
    : [];

  const fragment = document.createDocumentFragment();

  rows.forEach((row, rowIndex) => {
    row.forEach((piece, colIndex) => {
      const actualRow = boardFlipped ? 7 - rowIndex : rowIndex;
      const actualCol = boardFlipped ? 7 - colIndex : colIndex;

      const square = squareName(actualRow, actualCol);

      const button = document.createElement("button");

      button.type = "button";
      button.className = "square";

      button.dataset.square = square;

      button.classList.add(
        (actualRow + actualCol) % 2 === 0
          ? "light"
          : "dark"
      );

      if (square === selectedSquare) {
        button.classList.add("selected");
      }

      if (lastSquares.includes(square)) {
        button.classList.add("last-move");
      }

      if (legalMoves.some(move => move.to === square)) {
        const capture = legalMoves.some(move =>
          move.to === square &&
          (move.captured || move.flags.includes("e"))
        );

        button.classList.add(
          capture ? "capture-target" : "legal-target"
        );
      }

      if (piece) {
        const span = document.createElement("span");

        span.className = `piece ${piece.color === "w" ? "white" : "black"}`;
        span.textContent = PIECES[piece.color][piece.type];

        button.appendChild(span);
      }

      button.addEventListener("click", () => {
        handleSquareClick(square);
      });

      fragment.appendChild(button);
    });
  });

  elements.board.replaceChildren(fragment);

  renderCoordinates();
  renderMoveList();
  updateStatistics();
}

/* =========================================================
   MOVE LIST
========================================================= */

function renderMoveList() {
  const history = game.history();

  if (!history.length) {
    elements.moveList.innerHTML =
      `<div style="grid-column:1/-1;color:#8993a5;padding:12px 5px;">
        Moves will appear here.
      </div>`;

    return;
  }

  let html = "";

  for (let i = 0; i < history.length; i += 2) {
    const number = Math.floor(i / 2) + 1;
    const white = history[i];
    const black = history[i + 1] || "";

    html += `
      <div class="move-number">${number}.</div>
      <div>${white}</div>
      <div>${black}</div>
    `;
  }

  elements.moveList.innerHTML = html;
  elements.moveList.scrollTop = elements.moveList.scrollHeight;
}

/* =========================================================
   GAME STATUS
========================================================= */

function setGameStatus(message, state = "ready") {
  elements.gameStatus.textContent = message;

  elements.statusDot.classList.remove("ready", "error");

  if (state === "ready") {
    elements.statusDot.classList.add("ready");
  } else if (state === "error") {
    elements.statusDot.classList.add("error");
  }
}

function updateGameStatus() {
  if (gameFinished) return;

  if (game.isCheckmate()) {
    finishGame(
      game.turn() === humanColor ? "loss" : "win",
      "Checkmate"
    );
    return;
  }

  if (game.isStalemate()) {
    finishGame("draw", "Stalemate");
    return;
  }

  if (game.isThreefoldRepetition()) {
    finishGame("draw", "Threefold repetition");
    return;
  }

  if (game.isInsufficientMaterial()) {
    finishGame("draw", "Insufficient material");
    return;
  }

  if (game.isDraw()) {
    finishGame("draw", "Draw");
    return;
  }

  if (game.isCheck()) {
    setGameStatus(
      game.turn() === humanColor
        ? "You are in check."
        : "The bot is in check."
    );
    return;
  }

  setGameStatus(
    game.turn() === humanColor
      ? "Your turn."
      : "Stockfish is thinking…"
  );
}

/* =========================================================
   HUMAN MOVE INPUT
========================================================= */

function handleSquareClick(square) {
  if (gameFinished || gameBusy) return;
  if (game.turn() !== humanColor) return;

  const piece = game.get(square);

  if (selectedSquare) {
    const possible = legalMoves.find(move =>
      move.to === square
    );

    if (possible) {
      makeHumanMove(selectedSquare, square, possible);
      return;
    }
  }

  if (piece && piece.color === humanColor) {
    selectedSquare = square;

    legalMoves = game.moves({
      square,
      verbose: true
    });

    renderBoard();
    return;
  }

  selectedSquare = null;
  legalMoves = [];

  renderBoard();
}

async function makeHumanMove(from, to, possibleMove) {
  const beforeFen = game.fen();

  let promotion;

  if (possibleMove.flags.includes("p")) {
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
    console.error("Invalid move:", error);
    return;
  }

  if (!move) return;

  selectedSquare = null;
  legalMoves = [];

  gameBusy = true;
  renderBoard();

  setGameStatus("Analysing your move…");

  try {
    const accuracy = await evaluateHumanMove(beforeFen, move);

    if (accuracy !== null) {
      userAccuracies.push(accuracy);
    }

    renderBoard();
    updateGameStatus();

    if (!gameFinished) {
      await botMove();
    }
  } catch (error) {
    console.error("Move analysis failed:", error);

    setGameStatus(
      "Analysis failed. Check your connection and try again.",
      "error"
    );
  } finally {
    gameBusy = false;

    if (!gameFinished) {
      updateGameStatus();
    }
  }
}

/* =========================================================
   BOT TURN
========================================================= */

async function botMove() {
  if (gameFinished || game.isGameOver()) return;
  if (game.turn() === humanColor) return;

  gameBusy = true;

  setGameStatus("Stockfish is calculating…");

  try {
    const result = await engineSearch(
      game.fen(),
      getDepth(),
      CONFIG.maximumCandidates
    );

    if (gameFinished) return;

    const chosen = chooseBotMove(result.candidates);

    if (!chosen) {
      throw new Error("No usable engine move was returned.");
    }

    const moveData = uciToMove(chosen.move);

    if (!moveData) {
      throw new Error("Stockfish returned an invalid move.");
    }

    const move = game.move(moveData);

    if (!move) {
      throw new Error("Stockfish selected an illegal move.");
    }

    selectedSquare = null;
    legalMoves = [];

    renderBoard();
    updateGameStatus();
  } catch (error) {
    console.error("Bot move failed:", error);

    setGameStatus(
      "The engine could not complete its move. Check your connection.",
      "error"
    );
  } finally {
    gameBusy = false;
  }
}

/* =========================================================
   GAME START / RESET
========================================================= */

async function startGame() {
  if (gameBusy) return;

  humanColor =
    elements.playerColor.value === "black" ? "b" : "w";

  boardFlipped = humanColor === "b";

  game = new Chess();

  selectedSquare = null;
  legalMoves = [];

  userAccuracies = [];

  gameFinished = false;
  gameBusy = false;
  ratingUpdated = false;

  elements.resultModal.classList.add("hidden");

  elements.userSub.textContent =
    humanColor === "w" ? "Playing White" : "Playing Black";

  elements.botSub.textContent =
    `Configured accuracy: ${getBotAccuracy()}%`;

  renderBoard();
  updateGameStatus();

  setEngineStatus("Connecting to Stockfish…");

  try {
    await initializeEngine();

    if (humanColor === "b") {
      await botMove();
    }
  } catch (error) {
    console.error(error);

    setGameStatus(
      "Stockfish could not load. Check your internet connection.",
      "error"
    );
  }
}

/* =========================================================
   UNDO
========================================================= */

function undoMove() {
  if (gameBusy || gameFinished) return;

  selectedSquare = null;
  legalMoves = [];

  const history = game.history({ verbose: true });

  if (!history.length) return;

  const numberToUndo = Math.min(2, history.length);
  let removedHumanMoves = 0;

  for (let i = 0; i < numberToUndo; i++) {
    const undone = game.undo();

    if (undone && undone.color === humanColor) {
      removedHumanMoves++;
    }
  }

  if (removedHumanMoves) {
    userAccuracies.splice(
      Math.max(0, userAccuracies.length - removedHumanMoves),
      removedHumanMoves
    );
  }

  renderBoard();
  updateGameStatus();
}

/* =========================================================
   FLIP BOARD
========================================================= */

function flipBoard() {
  boardFlipped = !boardFlipped;
  renderBoard();
}

/* =========================================================
   RESIGNATION AND GAME RESULTS
========================================================= */

function finishGame(result, reason) {
  if (gameFinished) return;

  gameFinished = true;

  const average = userAccuracies.length
    ? userAccuracies.reduce((a, b) => a + b, 0) /
      userAccuracies.length
    : 0;

  const change = updateESPM(result, average);

  const titles = {
    win: "Victory",
    loss: "Defeat",
    draw: "Draw"
  };

  elements.resultTitle.textContent = titles[result];
  elements.resultDescription.textContent = reason;

  elements.resultAccuracy.textContent =
    userAccuracies.length
      ? `${average.toFixed(1)}%`
      : "—";

  elements.resultChange.textContent =
    `${change >= 0 ? "+" : ""}${change}`;

  elements.resultESPM.textContent =
    espm.toLocaleString();

  elements.resultModal.classList.remove("hidden");

  updateStatistics();

  setGameStatus(`${titles[result]} — ${reason}`);
}

function resignGame() {
  if (gameFinished || gameBusy) return;

  if (!confirm("Are you sure you want to resign?")) {
    return;
  }

  finishGame("loss", "Resignation");
}

/* =========================================================
   ESPM RATING CALCULATION
========================================================= */

function getEstimatedBotStrength() {
  const depth = getDepth();
  const accuracy = getBotAccuracy();

  /*
    This is an internal estimate for the custom ESPM system.
    It is not a measured Stockfish Elo rating.
  */

  return 300 + depth * 35 + accuracy * 1.5;
}

function updateESPM(result, averageAccuracy) {
  if (ratingUpdated) return 0;

  ratingUpdated = true;

  const score = result === "win"
    ? 1
    : result === "draw"
      ? 0.5
      : 0;

  const opponentStrength = getEstimatedBotStrength();

  const expected =
    1 / (
      1 +
      Math.pow(10, (opponentStrength - espm) / 400)
    );

  const accuracyAdjustment =
    averageAccuracy > 0
      ? (averageAccuracy - 50) * 0.08
      : 0;

  const change = Math.round(
    CONFIG.ratingK * (score - expected) +
    accuracyAdjustment
  );

  const previous = espm;

  espm = Math.max(0, espm + change);

  saveESPM();

  return espm - previous;
}

/* =========================================================
   BUTTONS
========================================================= */

elements.startButton.addEventListener("click", startGame);
elements.newGameButton.addEventListener("click", startGame);
elements.playAgainButton.addEventListener("click", startGame);

elements.undoButton.addEventListener("click", undoMove);
elements.flipButton.addEventListener("click", flipBoard);
elements.resignButton.addEventListener("click", resignGame);

/* =========================================================
   INITIAL PAGE SETUP
========================================================= */

updateAccuracyLabel();
updateStatistics();

renderBoard();

setEngineStatus("Engine not started");
setGameStatus("Choose your settings and start a game.");
