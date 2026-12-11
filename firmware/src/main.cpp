#include <Arduino.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WebSocketsClient.h>

#include "config.h"

#ifndef SENSOR_A1_START_PIN
#define SENSOR_A1_START_PIN 0
#endif
#ifndef SENSOR_A1_FINISH_PIN
#define SENSOR_A1_FINISH_PIN 1
#endif
#ifndef SENSOR_A2_START_PIN
#define SENSOR_A2_START_PIN 3
#endif
#ifndef SENSOR_A2_FINISH_PIN
#define SENSOR_A2_FINISH_PIN 4
#endif
#ifndef SENSOR_B1_START_PIN
#define SENSOR_B1_START_PIN 5
#endif
#ifndef SENSOR_B1_FINISH_PIN
#define SENSOR_B1_FINISH_PIN 6
#endif
#ifndef SENSOR_C1_START_PIN
#define SENSOR_C1_START_PIN 7
#endif
#ifndef SENSOR_C1_FINISH_PIN
#define SENSOR_C1_FINISH_PIN 10
#endif
#ifndef SENSOR_ACTIVE_LEVEL
#define SENSOR_ACTIVE_LEVEL LOW
#endif
#ifndef SENSOR_DEBOUNCE_MS
#define SENSOR_DEBOUNCE_MS 100UL
#endif
#ifndef LED_PIN
#define LED_PIN -1
#endif
#ifndef LED_ACTIVE_LEVEL
#define LED_ACTIVE_LEVEL LOW
#endif

namespace {
constexpr uint8_t SENSOR_COUNT = 8;
constexpr uint8_t ISR_QUEUE_SIZE = 16;
constexpr uint8_t EVENT_QUEUE_SIZE = 32;
constexpr uint32_t WIFI_RETRY_MS = 10000;
constexpr uint32_t EVENT_RETRY_MS = 1000;

struct SensorInterrupt {
  uint32_t timestamp;
  uint8_t lane;
  uint8_t sensor;
};

struct LapEvent {
  uint32_t seq;
  uint64_t t;
  uint32_t lastSentAt;
  uint8_t lane;
  uint8_t sensor;
};

volatile SensorInterrupt crossingQueue[ISR_QUEUE_SIZE];
volatile uint8_t crossingHead = 0;
volatile uint8_t crossingTail = 0;
volatile uint32_t interruptOverflowCount = 0;
LapEvent events[EVENT_QUEUE_SIZE];
uint8_t eventHead = 0;
uint8_t eventCount = 0;
uint32_t nextSeq = 0;
uint32_t lastAcceptedMicros[SENSOR_COUNT] = {};
bool hasAcceptedCrossing[SENSOR_COUNT] = {};
uint64_t microsEpoch = 0;
uint32_t lastObservedMicros = 0;
bool hasObservedMicros = false;
char bootId[17] = {};
bool socketStarted = false;
bool socketConnected = false;
bool tlsConfigErrorLogged = false;
uint32_t lastWiFiAttempt = 0;
Preferences preferences;
WebSocketsClient webSocket;

void IRAM_ATTR enqueueSensorInterrupt(uint8_t lane, uint8_t sensor) {
  const uint8_t next = static_cast<uint8_t>((crossingHead + 1U) % ISR_QUEUE_SIZE);
  if (next != crossingTail) {
    crossingQueue[crossingHead].timestamp = micros();
    crossingQueue[crossingHead].lane = lane;
    crossingQueue[crossingHead].sensor = sensor;
    crossingHead = next;
  } else {
    ++interruptOverflowCount;
  }
}

#define DEFINE_SENSOR_ISR(name, lane, sensor) \
  void IRAM_ATTR name() { enqueueSensorInterrupt(lane, sensor); }

DEFINE_SENSOR_ISR(onA1Start, 1, 0)
DEFINE_SENSOR_ISR(onA1Finish, 1, 1)
DEFINE_SENSOR_ISR(onA2Start, 2, 0)
DEFINE_SENSOR_ISR(onA2Finish, 2, 1)
DEFINE_SENSOR_ISR(onB1Start, 3, 0)
DEFINE_SENSOR_ISR(onB1Finish, 3, 1)
DEFINE_SENSOR_ISR(onC1Start, 4, 0)
DEFINE_SENSOR_ISR(onC1Finish, 4, 1)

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

void enqueueCrossing(uint32_t timestampMicros, uint8_t lane, uint8_t sensor) {
  if (hasObservedMicros && timestampMicros < lastObservedMicros) {
    microsEpoch += (1ULL << 32);
  }
  lastObservedMicros = timestampMicros;
  hasObservedMicros = true;

  const uint8_t sensorIndex = static_cast<uint8_t>((lane - 1U) * 2U + sensor);
  if (hasAcceptedCrossing[sensorIndex] &&
      static_cast<uint32_t>(timestampMicros - lastAcceptedMicros[sensorIndex]) <
          SENSOR_DEBOUNCE_MS * 1000UL) {
    return;
  }
  if (eventCount == EVENT_QUEUE_SIZE) {
    Serial.println("ERROR: event ring full; sensor event dropped");
    return;
  }

  const uint64_t eventTimeMs = (microsEpoch + timestampMicros) / 1000ULL;
  lastAcceptedMicros[sensorIndex] = timestampMicros;
  hasAcceptedCrossing[sensorIndex] = true;

  const uint32_t seq = ++nextSeq;
  preferences.putUInt("seq", nextSeq);
  const uint8_t index = static_cast<uint8_t>((eventHead + eventCount) % EVENT_QUEUE_SIZE);
  events[index] = {seq, eventTimeMs, 0, lane, sensor};
  ++eventCount;

  Serial.printf("{\"gate\":%u,\"seq\":%lu,\"t\":%llu,\"sensor\":\"%s\",\"team\":\"%s\",\"boot\":\"%s\"}\n",
                lane, static_cast<unsigned long>(seq),
                static_cast<unsigned long long>(eventTimeMs),
                sensor == 0 ? "start" : "finish", TEAM_ID, bootId);
}

void drainCrossingInterrupts() {
  uint32_t dropped = 0;
  noInterrupts();
  dropped = interruptOverflowCount;
  interruptOverflowCount = 0;
  interrupts();
  if (dropped > 0) {
    Serial.printf("ERROR: ISR queue overflow; %lu sensor event(s) lost\n",
                  static_cast<unsigned long>(dropped));
  }

  while (crossingTail != crossingHead) {
    noInterrupts();
    if (crossingTail == crossingHead) {
      interrupts();
      break;
    }
    const uint32_t timestamp = crossingQueue[crossingTail].timestamp;
    const uint8_t lane = crossingQueue[crossingTail].lane;
    const uint8_t sensor = crossingQueue[crossingTail].sensor;
    crossingTail = static_cast<uint8_t>((crossingTail + 1U) % ISR_QUEUE_SIZE);
    interrupts();
    enqueueCrossing(timestamp, lane, sensor);
  }
}

void sendPendingEvents() {
  if (!socketConnected) return;
  const uint32_t now = millis();

  for (uint8_t offset = 0; offset < eventCount; ++offset) {
    const uint8_t index = static_cast<uint8_t>((eventHead + offset) % EVENT_QUEUE_SIZE);
    LapEvent &event = events[index];
    if (event.lastSentAt != 0 &&
        static_cast<uint32_t>(now - event.lastSentAt) < EVENT_RETRY_MS) {
      continue;
    }

    char json[192];
    const int length = snprintf(
        json, sizeof(json),
        "{\"gate\":%u,\"seq\":%lu,\"t\":%llu,\"sensor\":\"%s\",\"team\":\"%s\",\"boot\":\"%s\"}",
        event.lane, static_cast<unsigned long>(event.seq),
        static_cast<unsigned long long>(event.t),
        event.sensor == 0 ? "start" : "finish", TEAM_ID, bootId);
    if (length > 0 && static_cast<size_t>(length) < sizeof(json) &&
        webSocket.sendTXT(json, static_cast<size_t>(length))) {
      event.lastSentAt = now == 0 ? 1 : now;
    }
  }
}

void updateLed() {
  if (LED_PIN < 0) return;
  if (socketConnected) {
    setLed(eventCount > 0);
    return;
  }

  const uint32_t period = WiFi.status() == WL_CONNECTED ? 1000U : 200U;
  setLed((millis() % period) < (period / 2U));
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

void attachSensors() {
  const uint8_t pins[SENSOR_COUNT] = {
      SENSOR_A1_START_PIN, SENSOR_A1_FINISH_PIN,
      SENSOR_A2_START_PIN, SENSOR_A2_FINISH_PIN,
      SENSOR_B1_START_PIN, SENSOR_B1_FINISH_PIN,
      SENSOR_C1_START_PIN, SENSOR_C1_FINISH_PIN,
  };
  void (*handlers[SENSOR_COUNT])() = {
      onA1Start, onA1Finish, onA2Start, onA2Finish,
      onB1Start, onB1Finish, onC1Start, onC1Finish,
  };
  for (uint8_t i = 0; i < SENSOR_COUNT; ++i) {
    pinMode(pins[i], INPUT_PULLUP);
    attachInterrupt(digitalPinToInterrupt(pins[i]), handlers[i],
                    SENSOR_ACTIVE_LEVEL == LOW ? FALLING : RISING);
  }
}
}  // namespace

void setup() {
  Serial.begin(115200);
  delay(300);

  attachSensors();
  if (LED_PIN >= 0) {
    pinMode(LED_PIN, OUTPUT);
    setLed(false);
  }

  preferences.begin("robodash", false);
  nextSeq = preferences.getUInt("seq", 0);
  const uint32_t randomA = esp_random();
  const uint32_t randomB = esp_random();
  snprintf(bootId, sizeof(bootId), "%08lx%08lx",
           static_cast<unsigned long>(randomA),
           static_cast<unsigned long>(randomB));

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWiFiAttempt = millis();
  Serial.printf("RoboDash 4-lane sprint timer ready; boot=%s, debounce=%lu ms\n",
                bootId, static_cast<unsigned long>(SENSOR_DEBOUNCE_MS));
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
  sendPendingEvents();
  updateLed();
  delay(2);
}
