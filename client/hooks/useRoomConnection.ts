"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { getSignalingSocket, disconnectSignalingSocket } from "@/utils/ws";
import {
  createConnection,
  getConnection,
  destroyConnection,
  WebRTCConnection,
} from "@/utils/webrtc";
import type { ServerToClientMessage } from "@/types/signaling";

export type ConnectionStatus =
  | "waiting"
  | "connecting"
  | "connected"
  | "disconnected"
  | "unreachable";


const CONNECT_TIMEOUT_MS = 20000;


const MAX_CONNECT_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 1000;
const PEER_RETRY_WAIT_MS = CONNECT_TIMEOUT_MS + 10000;

export function useRoomConnection(
  roomId: string,
  onConnectionReady: (conn: WebRTCConnection, worker: Worker) => void,
) {
  const router = useRouter();
  const workerRef = useRef<Worker | null>(null);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("waiting");
  const statusRef = useRef<ConnectionStatus>("waiting");
  function updateStatus(status: ConnectionStatus) {
    statusRef.current = status;
    setConnectionStatus(status);
  }

  const peerIdRef = useRef<string | null>(null);
  const isInitiatorRef = useRef(false);
  const attemptsRef = useRef(0);
  const pendingOfferRef = useRef<WebRTCConnection | null>(null);
  const failedConnRef = useRef<WebRTCConnection | null>(null);

  const attemptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peerWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const worker = new Worker("/worker.js");
    workerRef.current = worker;
    const socket = getSignalingSocket();

    function clearTimers() {
      for (const ref of [attemptTimerRef, retryTimerRef, peerWaitTimerRef]) {
        if (ref.current) clearTimeout(ref.current);
        ref.current = null;
      }
    }

    function isChannelOpen(): boolean {
      return getConnection()?.dataChannel?.readyState === "open";
    }

    function giveUp() {
      clearTimers();
      pendingOfferRef.current = null;
      destroyConnection();
      updateStatus("disconnected");
    }

    function wireConnection(conn: WebRTCConnection) {
      failedConnRef.current = null;
      conn.onConnect = () => {
        if (conn !== getConnection()) return;
        clearTimers();
        attemptsRef.current = 0;
        pendingOfferRef.current = null;
        updateStatus("connected");
      };
      conn.onError = () => handleConnectionProblem(conn);
      conn.onClose = () => handleConnectionProblem(conn);

      if (attemptTimerRef.current) clearTimeout(attemptTimerRef.current);
      attemptTimerRef.current = setTimeout(() => {
        attemptTimerRef.current = null;
        if (conn === getConnection() && !isChannelOpen()) {
          handleConnectionProblem(conn);
        }
      }, CONNECT_TIMEOUT_MS);

      onConnectionReady(conn, worker);
    }

    function handleConnectionProblem(conn: WebRTCConnection) {
      if (conn !== getConnection()) return;
      if (failedConnRef.current === conn) return;
      failedConnRef.current = conn;

      clearTimers();
      if (pendingOfferRef.current === conn) pendingOfferRef.current = null;
      if (!socket.isOpen) {
        updateStatus("unreachable");
        return;
      }

      const peerId = peerIdRef.current;
      if (!peerId) {
        giveUp();
        return;
      }

      if (isInitiatorRef.current) {
        if (attemptsRef.current >= MAX_CONNECT_ATTEMPTS) {
          giveUp();
          return;
        }
        updateStatus("connecting");
        const delay = RETRY_BASE_DELAY_MS * Math.max(1, attemptsRef.current);
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          if (peerIdRef.current === peerId) void initiateOffer(peerId);
        }, delay);
        return;
      }

      updateStatus("connecting");
      peerWaitTimerRef.current = setTimeout(() => {
        peerWaitTimerRef.current = null;
        if (statusRef.current !== "connected") giveUp();
      }, PEER_RETRY_WAIT_MS);
    }

    async function initiateOffer(targetId: string) {
      clearTimers();
      peerIdRef.current = targetId;
      isInitiatorRef.current = true;
      attemptsRef.current += 1;
      updateStatus("connecting");

      const conn = createConnection();
      pendingOfferRef.current = conn;
      wireConnection(conn);

      let offer: RTCSessionDescriptionInit;
      try {
        offer = await conn.createOffer();
      } catch {
        handleConnectionProblem(conn);
        return;
      }

      if (conn !== getConnection()) return;

      socket.send({
        type: "sending-signal",
        userToSignal: targetId,
        callerID: socket.clientId,
        signal: offer,
      });
    }

    async function handleUserJoined(
      payload: Extract<ServerToClientMessage, { type: "user-joined" }>,
    ) {
      const pending = pendingOfferRef.current;
      if (
        pending &&
        pending === getConnection() &&
        peerIdRef.current === payload.callerID &&
        socket.clientId > payload.callerID
      ) {
        return;
      }

      clearTimers();
      peerIdRef.current = payload.callerID;
      isInitiatorRef.current = false;
      pendingOfferRef.current = null;
      attemptsRef.current = 0;
      updateStatus("connecting");

      const conn = createConnection();
      wireConnection(conn);

      let answer: RTCSessionDescriptionInit;
      try {
        answer = await conn.createAnswer(payload.signal);
      } catch {
        handleConnectionProblem(conn);
        return;
      }
      if (conn !== getConnection()) return;

      socket.send({
        type: "returning-signal",
        callerID: payload.callerID,
        signal: answer,
      });
    }

    function handleReturnedSignal(
      msg: Extract<ServerToClientMessage, { type: "receiving-returned-signal" }>,
    ) {
      const conn = getConnection();
      if (!conn || conn !== pendingOfferRef.current) return;
      if (msg.id !== peerIdRef.current) return;
      pendingOfferRef.current = null;
      conn.handleAnswer(msg.signal).catch(() => handleConnectionProblem(conn));
    }

    socket.onMessage = (msg) => {
      switch (msg.type) {
        case "all-users": {
          const peerId = msg.users[0];
          if (!peerId) {
            if (isChannelOpen()) break;
            clearTimers();
            peerIdRef.current = null;
            pendingOfferRef.current = null;
            destroyConnection();
            updateStatus("waiting");
            break;
          }
          if (isChannelOpen() && peerIdRef.current === peerId) {
            updateStatus("connected");
            break;
          }
          attemptsRef.current = 0;
          void initiateOffer(peerId);
          break;
        }
        case "user-joined":
          void handleUserJoined(msg);
          break;
        case "receiving-returned-signal":
          handleReturnedSignal(msg);
          break;
        case "room-full":
          toast.error("Room is full");
          router.push("/");
          break;
        case "user-left":
          if (peerIdRef.current && msg.id !== peerIdRef.current) break;
          peerIdRef.current = null;
          giveUp();
          break;
      }
    };

    socket.onOpen = () => {
      socket.send({ type: "join-room", roomId, clientId: socket.clientId });
    };

    socket.onClose = () => {
      if (!isChannelOpen()) {
        clearTimers();
        updateStatus("unreachable");
      }
    };
    socket.connect();
    // return () => {
    //   clearTimers();
    //   socket.onMessage = null;
    //   socket.onOpen = null;
    //   socket.onClose = null;
    //   worker.terminate();
    //   disconnectSignalingSocket();
    //   destroyConnection();
    // };
  }, []);

  return { connectionStatus, workerRef };
}