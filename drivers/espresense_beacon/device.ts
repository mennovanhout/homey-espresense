import Homey, { FlowCardTriggerDevice } from 'homey';

import { ESPresenseClient } from '../../lib/classes/espresense'
import { ESPresenseDevice, DeviceMessageFunction, RoomMessageFunction, ESPresenseStatus } from '../../lib/types/espresense';
import { ESPresenseApp } from '../../app';

class ESPresenseBeaconDevice extends Homey.Device {
  private client?: ESPresenseClient = (this.homey.app as ESPresenseApp).client;

  private deviceId! : string;
  private lastseenTimestamp: number = 0;

  private whenDeviceIsNoLongerDetectedWithinXMinutesCard: FlowCardTriggerDevice|undefined;
  private whenDeviceIsDetectedAfterXMinutesCard: FlowCardTriggerDevice|undefined;
  private whenRoomChangesCard: FlowCardTriggerDevice|undefined;
  private whenDistanceChangesCard: FlowCardTriggerDevice|undefined;

  // Recent reports per node, only used when the "room_timeout" setting is > 0
  private recentReports: { [roomId: string]: { distance: number; timestamp: number } } = {};

  private timer?: ReturnType<typeof setInterval>;
  private connectionLostIntervalTimeInSeconds = 30;

  private boundDeviceMessageHandler? : DeviceMessageFunction;
  private boundRoomMessageHandler? : RoomMessageFunction;

  async onInit() {
    this.log('ESPresenseBeaconDevice been initialized');

    if (!this.hasCapability('espresense_beacon_room')) {
      await this.addCapability('espresense_beacon_room');
    }
    if (!this.hasCapability('espresense_beacon_roomname')) {
      await this.addCapability('espresense_beacon_roomname');
    }
    if (!this.hasCapability('espresense_distance_capability')) {
      await this.addCapability('espresense_distance_capability');
    }
    if (!this.hasCapability('espresense_status_capability')) {
      await this.addCapability('espresense_status_capability');
    }

    // Store device id for easy access
    this.deviceId = this.getData().id;

    // Flows
    this.whenDeviceIsNoLongerDetectedWithinXMinutesCard = this.homey.flow.getDeviceTriggerCard('beacon-when-device-is-no-longer-detected');
    this.whenDeviceIsDetectedAfterXMinutesCard = this.homey.flow.getDeviceTriggerCard('beacon-when-device-is-detected-after-x-minutes');
    this.whenRoomChangesCard = this.homey.flow.getDeviceTriggerCard('beacon-when-room-changes');
    this.whenDistanceChangesCard = this.homey.flow.getDeviceTriggerCard('beacon-distance-changed');

    await this.register();
  }

  async onAdded() {
    this.log('ESPresenseBeaconDevice has been added');
    this.client?.forceUpdate();
  }

  async onRenamed(name: string) {
    let deviceName;

    // Use Legacy mapping for overruling device names
    const mapping = this.homey.settings.get('mapping');
    if (mapping) {
      deviceName = mapping[this.deviceId];
    }

    if (!deviceName) {
      deviceName = name;
    }

    this.client?.registerDevice(this.deviceId, deviceName);
  }

  async register() {
    this.boundDeviceMessageHandler = this.deviceMessageHandler.bind(this);
    this.client?.on('deviceMessage', this.boundDeviceMessageHandler);
    this.boundRoomMessageHandler = this.roomMessageHandler.bind(this);
    this.client?.on('roomMessage', this.boundRoomMessageHandler);
  }

  async unRegister() {
    this.client?.off('deviceMessage', this.boundDeviceMessageHandler);
    this.client?.off('roomMessage', this.boundRoomMessageHandler);

    // Clear all timers
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async roomMessageHandler(roomId: string, roomProperty?: string, roomPayload? : string) {
    const currentRoomId = await this.getCapabilityValue('espresense_beacon_room');
    const currentRoomName = await this.getCapabilityValue('espresense_beacon_roomname');
    const roomName = this.client?.rooms[roomId]?.name;

    if (currentRoomId === roomId && roomName && currentRoomName !== roomName) {
      await this.setCapabilityValue('espresense_beacon_roomname', roomName);
    }
  }

  private hasValidDistance(distance?: number): distance is number {
    return typeof distance === 'number' && Number.isFinite(distance);
  }

  private getRoomName(roomId?: string | null): string {
    if (!roomId) {
      return '';
    }

    return this.client?.rooms[roomId]?.name || roomId;
  }

  private getMaxDistance(): number {
    const maxDistance = Number(this.getSetting('max_distance'));
    return Number.isFinite(maxDistance) && maxDistance > 0 ? maxDistance : 0;
  }

  private getRoomTimeout(): number {
    const roomTimeout = Number(this.getSetting('room_timeout'));
    return Number.isFinite(roomTimeout) && roomTimeout > 0 ? roomTimeout : 0;
  }

  /**
   * Nearest node based on recent reports only. Reports older than the room timeout are
   * dropped, so a node that stopped reporting can no longer "hold" the beacon.
   */
  private getNearestRecentReport(roomTimeout: number): { roomId: string; distance: number } | undefined {
    const now = Date.now();
    let nearest: { roomId: string; distance: number } | undefined;

    for (const [roomId, report] of Object.entries(this.recentReports)) {
      if (now - report.timestamp > roomTimeout * 1000) {
        delete this.recentReports[roomId];
      } else if (!nearest || report.distance < nearest.distance) {
        nearest = { roomId, distance: report.distance };
      }
    }

    return nearest;
  }

  private async setDistance(roomId: string, distance: number): Promise<void> {
    const currentDistance = await this.getCapabilityValue('espresense_distance_capability');
    await this.setCapabilityValue('espresense_distance_capability', distance);

    if (currentDistance !== distance) {
      await this.whenDistanceChangesCard?.trigger(this, {
        distance,
        'room-id': roomId,
        'room-name': this.getRoomName(roomId),
      }, {
        deviceId: this.deviceId,
        roomId,
        distance,
      }).catch(this.error);
    }
  }

  private async setBeaconRoom(deviceRoomId: string, distance: number): Promise<void> {
    const currentRoomId = await this.getCapabilityValue('espresense_beacon_room');
    const newRoomName = this.getRoomName(deviceRoomId);

    await this.setCapabilityValue('espresense_beacon_room', deviceRoomId);
    await this.setCapabilityValue('espresense_beacon_roomname', newRoomName);
    await this.setDistance(deviceRoomId, distance);

    if (currentRoomId && currentRoomId !== deviceRoomId) {
      await this.whenRoomChangesCard?.trigger(this, {
        'room-id': deviceRoomId,
        'room-name': newRoomName,
        'previous-room-id': currentRoomId,
        'previous-room-name': this.getRoomName(currentRoomId),
        'distance': distance,
      }, {
        deviceId: this.deviceId,
        roomId: deviceRoomId,
        previousRoomId: currentRoomId,
        distance,
      });
    }
  }

  async deviceMessageHandler(deviceId: string, deviceRoomId?: string, device?: ESPresenseDevice) {
    if (this.deviceId !== deviceId) {
      return;
    }

    if (device) {
      // Optional per-beacon limit: ignore reports from nodes that are too far away.
      // 0 (default) = no limit, so existing behaviour is unchanged.
      const maxDistance = this.getMaxDistance();
      if (maxDistance > 0 && this.hasValidDistance(device.distance) && device.distance > maxDistance) {
        return;
      }

      if (!device.name) {
        // Register correct name if there is none
        this.onRenamed(this.getName());
      }

      // We have data, set status online
      await this.setCapabilityValue('espresense_status_capability', ESPresenseStatus.Online);

      const currentRoomId = await this.getCapabilityValue('espresense_beacon_room');
      const currentDistance = await this.getCapabilityValue('espresense_distance_capability');
      const deviceDistance = device.distance;

      const roomTimeout = this.getRoomTimeout();

      if (roomTimeout > 0 && deviceRoomId && this.hasValidDistance(deviceDistance)) {
        // Optional: pick the nearest node among recent reports
        this.recentReports[deviceRoomId] = { distance: deviceDistance, timestamp: Date.now() };
        const nearest = this.getNearestRecentReport(roomTimeout);

        if (nearest && nearest.roomId !== currentRoomId) {
          await this.setBeaconRoom(nearest.roomId, nearest.distance);
        } else if (nearest) {
          await this.setDistance(nearest.roomId, nearest.distance);
        }
      } else if (this.hasValidDistance(deviceDistance)) {
        // Default (legacy) behaviour
        if (currentRoomId === deviceRoomId) {
          // Same room, update distance
          await this.setDistance(currentRoomId, deviceDistance);
          //this.log("Beacon, update distance:", deviceId, deviceRoomId, "distance:", deviceDistance);
        } else if (deviceRoomId && (!this.hasValidDistance(currentDistance) || (deviceDistance < currentDistance))) {
          // Nearest Room
          await this.setBeaconRoom(deviceRoomId, deviceDistance);
          //this.log("Beacon, update room:", deviceId, deviceRoomId, "distance:", deviceDistance);
        }
      }

      // Reactivated device
      const currentTimestamp = Date.now();
      if (this.lastseenTimestamp) {
        const deltaLastseenTimestamp = currentTimestamp - this.lastseenTimestamp;
        let flowDuration = 0;

        const flowArguments = await this.whenDeviceIsDetectedAfterXMinutesCard?.getArgumentValues(this);
        if (flowArguments && flowArguments.length > 0) {
          flowDuration = flowArguments[0].duration;
        }

        if (flowDuration >= 1 && deltaLastseenTimestamp > flowDuration*60*1000) {
          // Run device active again card
          await this.whenDeviceIsDetectedAfterXMinutesCard?.trigger(this, undefined, {
            deviceId: device.id,
            lastseenTimestamp: this.lastseenTimestamp,
            duration: deltaLastseenTimestamp
          });
        }
      }
      this.lastseenTimestamp = currentTimestamp

      // Add timer for losing connection
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = undefined;
      }

      this.timer = setInterval(async () => {
        const currentTimestamp = Date.now();
        if (this.lastseenTimestamp) {
          const deltaLastseenTimestamp = currentTimestamp - this.lastseenTimestamp;

          // If the device is more than 30 seconds away, set to offline
          if (deltaLastseenTimestamp > this.connectionLostIntervalTimeInSeconds*1000) {
            await this.setCapabilityValue('espresense_status_capability', ESPresenseStatus.Offline);
          }

          let flowDuration = 0;
          const flowArguments = await this.whenDeviceIsNoLongerDetectedWithinXMinutesCard?.getArgumentValues(this);
          if (flowArguments && flowArguments.length > 0) {
            flowDuration = flowArguments[0].duration;
          }

          // Run device not responding card if the duration has passed
          if (flowDuration >= 1 && deltaLastseenTimestamp > flowDuration*60*1000) {
            // Kill timer
            clearInterval(this.timer);
            this.timer = undefined;

            // Call trigger
            await this.whenDeviceIsNoLongerDetectedWithinXMinutesCard?.trigger(this, undefined, {
              deviceId: device.id,
              lastseenTimestamp: this.lastseenTimestamp,
              duration: deltaLastseenTimestamp
            })
          }
        }
      }, this.connectionLostIntervalTimeInSeconds * 1000);
    }
  }

  /**
   * onSettings is called when the user updates the device's settings.
   * @param {object} event the onSettings event data
   * @param {object} event.oldSettings The old settings object
   * @param {object} event.newSettings The new settings object
   * @param {string[]} event.changedKeys An array of keys changed since the previous version
   * @returns {Promise<string|void>} return a custom message that will be displayed
   */
  async onSettings({
    oldSettings,
    newSettings,
    changedKeys,
  }: {
    oldSettings: { [key: string]: boolean | string | number | undefined | null };
    newSettings: { [key: string]: boolean | string | number | undefined | null };
    changedKeys: string[];
  }): Promise<string | void> {
    this.log('ESPresenseBeaconDevice settings where changed');
  }

  async onDeleted() {
    this.log('ESPresenseBeaconDevice has been removed');
  }

  async onUninit(): Promise<void> {
    this.log('ESPresenseBeaconDevice has been uninit');
    await this.unRegister();
    return super.onUninit();
  }
}

module.exports = ESPresenseBeaconDevice;
