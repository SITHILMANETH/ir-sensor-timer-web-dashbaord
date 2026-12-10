#include <Arduino.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WebSocketsClient.h>

#include "config.h"

#ifndef SENSOR_PIN
#define SENSOR_PIN 4
#endif
#ifndef SENSOR_ACTIVE_LEVEL
#define SENSOR_ACTIVE_LEVEL LOW
#endif
#ifndef MIN_LAP_MS
#define MIN_LAP_MS 1000UL
#endif
#ifndef LED_PIN
#define LED_PIN -1
#endif
#ifndef LED_ACTIVE_LEVEL
#define LED_ACTIVE_LEVEL LOW
#endif

namespace {
constexpr uint8_t ISR_QUEUE_SIZE = 8;
constexpr uint8_t EVENT_QUEUE_SIZE = 32;
constexpr uint32_t WIFI_RETRY_MS = 10000;
constexpr uint32_t EVENT_RETRY_MS = 1000;

volatile uint32_t crossingMicros[ISR_QUEUE_SIZE];
volatile uint8_t crossingHead = 0;
volatile uint8_t crossingTail = 0;
volatile uint32_t interruptOverflowCount = 0;

struct LapEvent {
  uint32_t seq;
  uint64_t t;
  uint32_t lastSentAt;
};

LapEvent events[EVENT_QUEUE_SIZE];
uint8_t eventHead = 0;
uint8_t eventCount = 0;
uint32_t nextSeq = 0;
uint32_t lastAcceptedMicros = 0;
uint64_t microsEpoch = 0;
bool hasAcceptedCrossing = false;
char bootId[17] = {};
bool socketStarted = false;
bool socketConnected = false;
bool tlsConfigErrorLogged = false;
uint32_t lastWiFiAttempt = 0;
uint32_t crossingLedUntil = 0;
Preferences preferences;
WebSocketsClient webSocket;

void IRAM_ATTR onCrossing() {
  const uint8_t next = static_cast<uint8_t>((crossingHead + 1U) % ISR_QUEUE_SIZE);
  if (next != crossingTail) {
    crossingMicros[crossingHead] = micros();
    crossingHead = next;
  } else {
    ++interruptOverflowCount;
  }
}

void setLed(bool on) {
  if (LED_PIN < 0) return;
  digitalWrite(LED_PIN, on == (LED_ACTIVE_LEVEL == HIGH) ? HIGH : LOW);
}

void removeAcknowledged(uint32_t seq) {
  for (uint8_t offset = 0; offset < eventCount; ++offset) {
    const uint8_t index = static_cast<uint8_t>((eventHead + offset) % EVENT_QUEUE_SIZE);
    if (events[index].seq != seq) continue;

    for (uint8_t move = offset; move + 1U < eventCount; ++move) {
      const uint8_t to = static_cast<uint8_t>((eventHead + move) % EVENT_QUEUE_SIZE);
      const uint8_t from = static_cast<uint8_t>((eventHead + move + 1U) % EVENT_QUEUE_SIZE);
      events[to] = events[from];
    }
    --eventCount;
    return;
  }
}

void onWebSocketEvent(WStype_t type, uint8_t *payload, size_t length) {
  if (type == WStype_CONNECTED) {
    socketConnected = true;
    Serial.println("WebSocket connected");
    for (uint8_t i = 0; i < eventCount; ++i) {
      events[(eventHead + i) % EVENT_QUEUE_SIZE].lastSentAt = 0;
    }
  } else if (type == WStype_DISCONNECTED) {
    socketConnected = false;
    Serial.println("WebSocket disconnected; reconnecting");
  } else if (type == WStype_TEXT) {
    JsonDocument message;
    const DeserializationError error = deserializeJson(message, payload, length);
    if (error || message["type"] != "ack") return;
    if (message["boot"].is<const char *>() &&
        strcmp(message["boot"].as<const char *>(), bootId) == 0 &&
        message["seq"].is<uint32_t>()) {
      removeAcknowledged(message["seq"].as<uint32_t>());
    }
  } else if (type == WStype_ERROR) {
    Serial.println("WebSocket transport error");
  }
}

void enqueueCrossing(uint32_t timestampMicros) {
  if (hasAcceptedCrossing &&
      static_cast<uint32_t>(timestampMicros - lastAcceptedMicros) < MIN_LAP_MS * 1000UL) {
    return;
  }

  if (hasAcceptedCrossing && timestampMicros < lastAcceptedMicros) {
    microsEpoch += (1ULL << 32);
  }
  const uint64_t eventTimeMs = (microsEpoch + timestampMicros) / 1000ULL;
  lastAcceptedMicros = timestampMicros;
  hasAcceptedCrossing = true;

  const uint32_t seq = ++nextSeq;
  preferences.putUInt("seq", nextSeq);

  Serial.printf(
      "{\"gate\":1,\"seq\":%lu,\"t\":%llu,\"team\":\"%s\",\"boot\":\"%s\"}\n",
      static_cast<unsigned long>(seq),
      static_cast<unsigned long long>(eventTimeMs),
      TEAM_ID,
      bootId);

  if (eventCount == EVENT_QUEUE_SIZE) {
    Serial.println("ERROR: event ring full; crossing dropped");
    return;
  }

  const uint8_t index = static_cast<uint8_t>((eventHead + eventCount) % EVENT_QUEUE_SIZE);
  events[index] = {seq, eventTimeMs, 0};
  ++eventCount;
  crossingLedUntil = millis() + 180U;
}

void drainCrossingInterrupts() {
  uint32_t dropped = 0;
  noInterrupts();
  dropped = interruptOverflowCount;
  interruptOverflowCount = 0;
  interrupts();
  if (dropped > 0) {
    Serial.printf("ERROR: ISR timestamp queue overflow; %lu crossing(s) lost\n",
                  static_cast<unsigned long>(dropped));
  }

  while (crossingTail != crossingHead) {
    noInterrupts();
    if (crossingTail == crossingHead) {
      interrupts();
      break;
    }
    const uint32_t timestamp = crossingMicros[crossingTail];
    crossingTail = static_cast<uint8_t>((crossingTail + 1U) % ISR_QUEUE_SIZE);
    interrupts();
    enqueueCrossing(timestamp);
  }
}

void sendPendingEvents() {
  if (!socketConnected) return;
  const uint32_t now = millis();

  for (uint8_t offset = 0; offset < eventCount; ++offset) {
    const uint8_t index = static_cast<uint8_t>((eventHead + offset) % EVENT_QUEUE_SIZE);
    LapEvent &event = events[index];
    if (event.lastSentAt != 0 && static_cast<uint32_t>(now - event.lastSentAt) < EVENT_RETRY_MS) {
      continue;
    }

    char json[192];
    const int length = snprintf(
        json,
        sizeof(json),
        "{\"gate\":1,\"seq\":%lu,\"t\":%llu,\"team\":\"%s\",\"boot\":\"%s\"}",
        static_cast<unsigned long>(event.seq),
        static_cast<unsigned long long>(event.t),
        TEAM_ID,
        bootId);
    if (length > 0 && static_cast<size_t>(length) < sizeof(json) &&
        webSocket.sendTXT(json, static_cast<size_t>(length))) {
      event.lastSentAt = now == 0 ? 1 : now;
    }
  }
}

void updateLed() {
  if (LED_PIN < 0) return;
  const uint32_t now = millis();
  if (socketConnected) {
    setLed(static_cast<int32_t>(crossingLedUntil - now) > 0 || eventCount > 0);
    return;
  }

  const uint32_t period = WiFi.status() == WL_CONNECTED ? 1000U : 200U;
  setLed((now % period) < (period / 2U));
}

void startSocket() {
  if (socketStarted || WiFi.status() != WL_CONNECTED) return;
  if (strlen(TLS_ROOT_CA) == 0) {
    if (!tlsConfigErrorLogged) {
      Serial.println("ERROR: TLS_ROOT_CA is empty; refusing unverified WSS");
      tlsConfigErrorLogged = true;
    }
    return;
  }

  char path[256];
  snprintf(path, sizeof(path),
           "/ws?role=device&device=%s&token=%s", DEVICE_ID, DEVICE_TOKEN);
  webSocket.beginSslWithCA(WORKER_HOST, 443, path, TLS_ROOT_CA);
  webSocket.onEvent(onWebSocketEvent);
  webSocket.setReconnectInterval(5000);
  webSocket.enableHeartbeat(15000, 3000, 2);
  socketStarted = true;
  Serial.println("Starting verified WSS connection");
}

void handleSerialTest() {
  static char input[24];
  static uint8_t length = 0;
  while (Serial.available()) {
    const char ch = static_cast<char>(Serial.read());
    if (ch == '\r') continue;
    if (ch == '\n') {
      input[length] = '\0';
      if (strcmp(input, "test") == 0 || strcmp(input, "t") == 0) {
        enqueueCrossing(micros());
        Serial.println("Test crossing queued");
      }
      length = 0;
    } else if (length + 1U < sizeof(input)) {
      input[length++] = ch;
    } else {
      length = 0;
    }
  }
}
}  // namespace

void setup() {
  Serial.begin(115200);
  delay(300);

  pinMode(SENSOR_PIN, INPUT_PULLUP);
  if (LED_PIN >= 0) {
    pinMode(LED_PIN, OUTPUT);
    setLed(false);
  }

  preferences.begin("robodash", false);
  nextSeq = preferences.getUInt("seq", 0);
  uint32_t randomA = esp_random();
  uint32_t randomB = esp_random();
  snprintf(bootId, sizeof(bootId), "%08lx%08lx",
           static_cast<unsigned long>(randomA),
           static_cast<unsigned long>(randomB));

  attachInterrupt(
      digitalPinToInterrupt(SENSOR_PIN),
      onCrossing,
      SENSOR_ACTIVE_LEVEL == LOW ? FALLING : RISING);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWiFiAttempt = millis();
  Serial.printf("RoboDash gate ready; boot=%s, min-lap=%lu ms\n",
                bootId, static_cast<unsigned long>(MIN_LAP_MS));
}

void loop() {
  const uint32_t now = millis();
  if (WiFi.status() != WL_CONNECTED &&
      static_cast<uint32_t>(now - lastWiFiAttempt) >= WIFI_RETRY_MS) {
    lastWiFiAttempt = now;
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }

  if (WiFi.status() == WL_CONNECTED) startSocket();
  if (socketStarted) webSocket.loop();

  drainCrossingInterrupts();
  handleSerialTest();
  sendPendingEvents();
  updateLed();
  delay(2);
}
