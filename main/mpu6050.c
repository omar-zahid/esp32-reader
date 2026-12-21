#include "sensors.h"
#include "driver/i2c_master.h"
#include "esp_check.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define REG_ACCEL_CONFIG  0x1C
#define REG_ACCEL_XOUT_H  0x3B
#define REG_PWR_MGMT_1    0x6B
#define REG_WHO_AM_I      0x75
#define TIMEOUT_MS        100
#define ACCEL_RANGE_4G    0x08
#define ACCEL_LSB_PER_G   8192.0f
#define GYRO_LSB_PER_DPS  131.0f

static const char *TAG = "mpu6050";
static i2c_master_bus_handle_t bus;
static i2c_master_dev_handle_t dev;

static esp_err_t write_reg(uint8_t reg, uint8_t value)
{
    uint8_t buf[2] = {reg, value};
    return i2c_master_transmit(dev, buf, sizeof(buf), TIMEOUT_MS);
}

static esp_err_t attach(void)
{
    uint16_t addr = 0;
    for (uint16_t a = 0x68; a <= 0x69 && !addr; a++) {
        if (i2c_master_probe(bus, a, TIMEOUT_MS) == ESP_OK) {
            addr = a;
        }
    }
    ESP_RETURN_ON_FALSE(addr, ESP_ERR_NOT_FOUND, TAG, "no device at 0x68/0x69");

    i2c_device_config_t cfg = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = addr,
        .scl_speed_hz = 100000,
    };
    ESP_RETURN_ON_ERROR(i2c_master_bus_add_device(bus, &cfg, &dev), TAG, "add device failed");

    uint8_t reg = REG_WHO_AM_I, who = 0;
    esp_err_t err = write_reg(REG_PWR_MGMT_1, 0x80);
    vTaskDelay(pdMS_TO_TICKS(100));
    if (err == ESP_OK) {
        err = write_reg(REG_PWR_MGMT_1, 0x01);
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    if (err == ESP_OK) {
        // The default +/-2 g range clips single-axis shakes below the alarm threshold.
        err = write_reg(REG_ACCEL_CONFIG, ACCEL_RANGE_4G);
    }
    if (err == ESP_OK) {
        err = i2c_master_transmit_receive(dev, &reg, 1, &who, 1, TIMEOUT_MS);
    }
    if (err != ESP_OK) {
        i2c_master_bus_rm_device(dev);
        dev = NULL;
        return err;
    }
    ESP_LOGI(TAG, "found at 0x%02x, WHO_AM_I=0x%02x", addr, who);
    return ESP_OK;
}

esp_err_t mpu6050_init(void)
{
    i2c_master_bus_config_t cfg = {
        .i2c_port = I2C_NUM_0,
        .sda_io_num = PIN_I2C_SDA,
        .scl_io_num = PIN_I2C_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    ESP_RETURN_ON_ERROR(i2c_new_master_bus(&cfg, &bus), TAG, "i2c bus init failed");
    return attach();
}

esp_err_t mpu6050_read(mpu6050_reading_t *out)
{
    if (!bus) {
        return ESP_ERR_INVALID_STATE;
    }
    if (!dev) {
        ESP_RETURN_ON_ERROR(attach(), TAG, "not attached");
    }
    uint8_t reg = REG_ACCEL_XOUT_H, raw[14];
    esp_err_t err = i2c_master_transmit_receive(dev, &reg, 1, raw, sizeof(raw), TIMEOUT_MS);
    if (err != ESP_OK) {
        i2c_master_bus_rm_device(dev);
        dev = NULL;
        return err;
    }
    int16_t v[7];
    for (int i = 0; i < 7; i++) {
        v[i] = (int16_t)(raw[2 * i] << 8 | raw[2 * i + 1]);
    }
    for (int i = 0; i < 3; i++) {
        out->accel_g[i] = v[i] / ACCEL_LSB_PER_G;
        out->gyro_dps[i] = v[4 + i] / GYRO_LSB_PER_DPS;
    }
    out->temp_c = v[3] / 340.0f + 36.53f;
    return ESP_OK;
}
