#pragma once

// Copy this file to config.h and replace every placeholder.
#define WIFI_SSID "YOUR_PHONE_HOTSPOT"
#define WIFI_PASSWORD "YOUR_HOTSPOT_PASSWORD"
#define WORKER_HOST "your-worker.your-account.workers.dev"
#define DEVICE_TOKEN "replace-with-the-DEVICE_TOKEN-worker-secret"
#define DEVICE_ID "gate-1"
#define TEAM_ID "T01"

// Four independent sprint timers: two sensors per lane.
// Choose GPIOs exposed by your board. Avoid strap, flash and USB pins.
#define SENSOR_A1_START_PIN 0
#define SENSOR_A1_FINISH_PIN 1
#define SENSOR_A2_START_PIN 3
#define SENSOR_A2_FINISH_PIN 4
#define SENSOR_B1_START_PIN 5
#define SENSOR_B1_FINISH_PIN 6
#define SENSOR_C1_START_PIN 7
#define SENSOR_C1_FINISH_PIN 10
#define SENSOR_ACTIVE_LEVEL LOW
#define SENSOR_DEBOUNCE_MS 100UL

// Typical ESP32-C3 SuperMini onboard LED is GPIO8 active LOW. Verify your
// board; set LED_PIN to -1 to disable it.
#define LED_PIN 8
#define LED_ACTIVE_LEVEL LOW

// Paste the trusted ROOT CA certificate PEM for WORKER_HOST as a C string.
// Example formatting:
// #define TLS_ROOT_CA "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n"
// Leave empty until configured: firmware refuses to open an unverified WSS.
#define TLS_ROOT_CA ""
