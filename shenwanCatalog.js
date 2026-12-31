/**
 * Shenwan Level-1 & Level-2 Industry Hierarchy & Representative Constituents
 * Aligned with Futu NiuNiu A-share Industry Heatmap structure.
 * Computes live market-cap-weighted returns from Tencent batch quotes.
 */

const SHENWAN_L2_SECTORS = [
  // 1. 电子
  { code: 'SW_SEMI', name: '半导体', parentGroup: '电子', refCapYi: 98000, stocks: ['sh688981', 'sh688041', 'sz002371', 'sh603501', 'sh688008', 'sh688012'] },
  { code: 'SW_CE', name: '消费电子', parentGroup: '电子', refCapYi: 42000, stocks: ['sz002475', 'sh601138', 'sz002241', 'sz300433', 'sz002600'] },
  { code: 'SW_COMP', name: '元件', parentGroup: '电子', refCapYi: 26000, stocks: ['sz002463', 'sz002916', 'sh600183', 'sz300476', 'sz002384'] },
  { code: 'SW_OPT', name: '光学光电子', parentGroup: '电子', refCapYi: 18000, stocks: ['sz000725', 'sz000100', 'sh600703', 'sz002456'] },
  { code: 'SW_ECHEM', name: '电子化学品 II', parentGroup: '电子', refCapYi: 9500, stocks: ['sh688126', 'sz300666', 'sz300054', 'sh688019'] },

  // 2. 银行
  { code: 'SW_BANK_L', name: '国有大型银行 II', parentGroup: '银行', refCapYi: 122000, stocks: ['sh601398', 'sh601288', 'sh601939', 'sh601988', 'sh601658', 'sh601328'] },
  { code: 'SW_BANK_J', name: '股份制银行 II', parentGroup: '银行', refCapYi: 34000, stocks: ['sh600036', 'sh601166', 'sz000001', 'sh600000', 'sh601998'] },
  { code: 'SW_BANK_C', name: '城商行 II', parentGroup: '银行', refCapYi: 16000, stocks: ['sh601229', 'sh601169', 'sz002142', 'sh601009', 'sh600919'] },

  // 3. 医药生物
  { code: 'SW_PHARMA', name: '化学制药', parentGroup: '医药生物', refCapYi: 28000, stocks: ['sh600276', 'sz002422', 'sz000963', 'sh600196', 'sh688235'] },
  { code: 'SW_MEDDEV', name: '医疗器械', parentGroup: '医药生物', refCapYi: 22000, stocks: ['sz300760', 'sh688271', 'sz300015', 'sz002223', 'sh688617'] },
  { code: 'SW_MEDSVC', name: '医疗服务', parentGroup: '医药生物', refCapYi: 14000, stocks: ['sh603259', 'sz300347', 'sz300759', 'sz300015', 'sh600763'] },
  { code: 'SW_BIOPH', name: '生物制品', parentGroup: '医药生物', refCapYi: 12000, stocks: ['sz300122', 'sz000661', 'sh688180', 'sz300142'] },
  { code: 'SW_TCM', name: '中药 II', parentGroup: '医药生物', refCapYi: 13000, stocks: ['sh600436', 'sz000538', 'sh600085', 'sz000999'] },

  // 4. 电力设备
  { code: 'SW_BAT', name: '电池', parentGroup: '电力设备', refCapYi: 32000, stocks: ['sz300750', 'sz300014', 'sz002074', 'sz300207', 'sh688005'] },
  { code: 'SW_PV', name: '光伏设备', parentGroup: '电力设备', refCapYi: 21000, stocks: ['sz300274', 'sh601012', 'sz002459', 'sh688599', 'sh688223'] },
  { code: 'SW_GRID', name: '电网设备', parentGroup: '电力设备', refCapYi: 20000, stocks: ['sh600406', 'sz002028', 'sh601179', 'sh600089', 'sz000400'] },
  { code: 'SW_WIND', name: '风电设备', parentGroup: '电力设备', refCapYi: 7500, stocks: ['sz002202', 'sh601615', 'sz300772', 'sh603218'] },

  // 5. 非银金融
  { code: 'SW_SEC', name: '证券 II', parentGroup: '非银金融', refCapYi: 42000, stocks: ['sh600030', 'sz300059', 'sh601211', 'sh601688', 'sh600837', 'sh601066'] },
  { code: 'SW_INS', name: '保险 II', parentGroup: '非银金融', refCapYi: 32000, stocks: ['sh601318', 'sh601628', 'sh601601', 'sh601336', 'sh601319'] },
  { code: 'SW_MFIN', name: '多元金融', parentGroup: '非银金融', refCapYi: 5500, stocks: ['sh600705', 'sh600901', 'sz002647', 'sh600061'] },

  // 6. 通信
  { code: 'SW_COMMSV', name: '通信服务', parentGroup: '通信', refCapYi: 38000, stocks: ['sh600941', 'sh601728', 'sh600050', 'sh601698'] },
  { code: 'SW_COMMEQ', name: '通信设备', parentGroup: '通信', refCapYi: 34000, stocks: ['sz300308', 'sz300502', 'sz000063', 'sh603083', 'sz002465'] },

  // 7. 机械设备
  { code: 'SW_GENEQ', name: '通用设备', parentGroup: '机械设备', refCapYi: 24000, stocks: ['sz300124', 'sh601100', 'sz002008', 'sh688017'] },
  { code: 'SW_AUTOEQ', name: '自动化设备', parentGroup: '机械设备', refCapYi: 22000, stocks: ['sz300124', 'sz002050', 'sh688169', 'sz300024'] },
  { code: 'SW_SPECEQ', name: '专用设备', parentGroup: '机械设备', refCapYi: 19000, stocks: ['sz300450', 'sh688012', 'sz300316', 'sh603699'] },
  { code: 'SW_CONEQ', name: '工程机械', parentGroup: '机械设备', refCapYi: 14000, stocks: ['sh600031', 'sz000157', 'sz000425', 'sh601100'] },
  { code: 'SW_RAIL', name: '轨交设备 II', parentGroup: '机械设备', refCapYi: 6500, stocks: ['sh601766', 'sh688009', 'sz000976', 'sh600495'] },

  // 8. 石油石化
  { code: 'SW_REFINE', name: '炼化及贸易', parentGroup: '石油石化', refCapYi: 36000, stocks: ['sh601857', 'sh600028', 'sh600346', 'sz002493'] },
  { code: 'SW_OILGAS', name: '油气开采 II', parentGroup: '石油石化', refCapYi: 18000, stocks: ['sh600938', 'sh600256', 'sh600759', 'sz000968'] },
  { code: 'SW_OILSVC', name: '油服', parentGroup: '石油石化', refCapYi: 5000, stocks: ['sh601808', 'sh600871', 'sz002353', 'sh600583'] },

  // 9. 计算机
  { code: 'SW_SOFT', name: '软件开发', parentGroup: '计算机', refCapYi: 26000, stocks: ['sh688111', 'sz002230', 'sh600588', 'sz300033', 'sh600570'] },
  { code: 'SW_ITSVC', name: 'IT服务 II', parentGroup: '计算机', refCapYi: 18000, stocks: ['sz300339', 'sz002410', 'sh600536', 'sz300454'] },
  { code: 'SW_COMPHW', name: '计算机设备', parentGroup: '计算机', refCapYi: 17000, stocks: ['sz000977', 'sh603019', 'sz002415', 'sz002236'] },

  // 10. 汽车
  { code: 'SW_AUTOP', name: '汽车零部件', parentGroup: '汽车', refCapYi: 29000, stocks: ['sh600660', 'sh601689', 'sz002920', 'sh603596', 'sz002050'] },
  { code: 'SW_CAR', name: '乘用车', parentGroup: '汽车', refCapYi: 24000, stocks: ['sz002594', 'sh600104', 'sh601633', 'sz000625', 'sh601127'] },
  { code: 'SW_TRUCK', name: '商用车', parentGroup: '汽车', refCapYi: 6500, stocks: ['sh600066', 'sz000951', 'sh600166', 'sh600377'] },

  // 11. 有色金属
  { code: 'SW_INDMET', name: '工业金属', parentGroup: '有色金属', refCapYi: 24000, stocks: ['sh601899', 'sh603993', 'sh601600', 'sz000807', 'sz000878'] },
  { code: 'SW_MINMET', name: '小金属', parentGroup: '有色金属', refCapYi: 12000, stocks: ['sh600111', 'sz002428', 'sh600549', 'sz000960'] },
  { code: 'SW_GOLD', name: '贵金属', parentGroup: '有色金属', refCapYi: 10000, stocks: ['sh600547', 'sh600489', 'sz000975', 'sh600988'] },
  { code: 'SW_ENMET', name: '能源金属', parentGroup: '有色金属', refCapYi: 9000, stocks: ['sz002460', 'sz002466', 'sh603799', 'sz300618'] },

  // 12. 食品饮料
  { code: 'SW_LIQ', name: '白酒 II', parentGroup: '食品饮料', refCapYi: 38000, stocks: ['sh600519', 'sz000858', 'sz000568', 'sh600809', 'sz002304'] },
  { code: 'SW_DRINK', name: '饮料乳品', parentGroup: '食品饮料', refCapYi: 11000, stocks: ['sh600887', 'sh605499', 'sh600600', 'sz000895'] },
  { code: 'SW_FOOD', name: '调味发酵品', parentGroup: '食品饮料', refCapYi: 7500, stocks: ['sh603288', 'sh600305', 'sh603345', 'sz002557'] },

  // 13. 基础化工
  { code: 'SW_CHEM', name: '化学制品', parentGroup: '基础化工', refCapYi: 22000, stocks: ['sh600309', 'sh600426', 'sz002064', 'sz002648'] },
  { code: 'SW_RAWCH', name: '化学原料', parentGroup: '基础化工', refCapYi: 11000, stocks: ['sh600309', 'sz002092', 'sh600409', 'sz000792'] },
  { code: 'SW_AGROCH', name: '农化制品', parentGroup: '基础化工', refCapYi: 9500, stocks: ['sh600096', 'sz000792', 'sz002258', 'sh600486'] },

  // 14. 公用事业 & 交通运输
  { code: 'SW_POWER', name: '电力', parentGroup: '公用事业', refCapYi: 32000, stocks: ['sh600900', 'sh600011', 'sh601985', 'sh600795', 'sh600886'] },
  { code: 'SW_GAS', name: '燃气', parentGroup: '公用事业', refCapYi: 5000, stocks: ['sh600803', 'sz002911', 'sh600617', 'sh601139'] },
  { code: 'SW_PORT', name: '航运港口', parentGroup: '交通运输', refCapYi: 12000, stocks: ['sh601919', 'sh600018', 'sh601872', 'sh601018'] },
  { code: 'SW_RAILRD', name: '铁路公路', parentGroup: '交通运输', refCapYi: 11000, stocks: ['sh601816', 'sh601006', 'sh600377', 'sh600548'] },
  { code: 'SW_LOG', name: '物流', parentGroup: '交通运输', refCapYi: 9000, stocks: ['sz002352', 'sh600233', 'sz002120', 'sz002468'] },
  { code: 'SW_AIR', name: '航空', parentGroup: '交通运输', refCapYi: 7500, stocks: ['sh601111', 'sh600029', 'sh600115', 'sh601021'] },

  // 15. 煤炭 & 国防军工 & 建筑 & 家电 & 传媒 & 农林 & 地产 & 钢铁
  { code: 'SW_COAL', name: '煤炭开采', parentGroup: '煤炭', refCapYi: 24000, stocks: ['sh601088', 'sh601225', 'sh601898', 'sh600188', 'sh600985'] },
  { code: 'SW_AVIA', name: '航空装备 II', parentGroup: '国防军工', refCapYi: 14000, stocks: ['sh600760', 'sh600893', 'sz000768', 'sh600038'] },
  { code: 'SW_MIL_E', name: '军工电子 II', parentGroup: '国防军工', refCapYi: 9500, stocks: ['sz002179', 'sh688002', 'sz002025', 'sz300474'] },
  { code: 'SW_INFRA', name: '基础建设', parentGroup: '建筑装饰', refCapYi: 18000, stocks: ['sh601668', 'sh601390', 'sh601186', 'sh601800'] },
  { code: 'SW_WHITE', name: '白色家电', parentGroup: '家用电器', refCapYi: 21000, stocks: ['sz000333', 'sz000651', 'sh600690', 'sz000921'] },
  { code: 'SW_GAME', name: '游戏 II', parentGroup: '传媒', refCapYi: 9500, stocks: ['sz002555', 'sz300418', 'sz002602', 'sz002624'] },
  { code: 'SW_PUB', name: '出版', parentGroup: '传媒', refCapYi: 7500, stocks: ['sh601928', 'sh601098', 'sh600373', 'sz000719'] },
  { code: 'SW_AGRI', name: '养殖业', parentGroup: '农林牧渔', refCapYi: 13000, stocks: ['sz002714', 'sz300498', 'sz002311', 'sh600975'] },
  { code: 'SW_BMAT', name: '玻璃玻纤', parentGroup: '建筑材料', refCapYi: 8500, stocks: ['sh600176', 'sh601636', 'sz002080', 'sh600585'] },
  { code: 'SW_REAL', name: '房地产开发', parentGroup: '房地产', refCapYi: 14000, stocks: ['sh600048', 'sz000002', 'sz001979', 'sh600383'] },
  { code: 'SW_STEEL', name: '普钢', parentGroup: '钢铁', refCapYi: 11000, stocks: ['sh600019', 'sz000932', 'sh600010', 'sz000709'] },
  { code: 'SW_RETAIL', name: '一般零售', parentGroup: '商贸零售', refCapYi: 8500, stocks: ['sh601933', 'sz002419', 'sh600859', 'sz002277'] },
  { code: 'SW_ENV', name: '环境治理', parentGroup: '环保', refCapYi: 7500, stocks: ['sh600323', 'sz300070', 'sh601200', 'sz000826'] }
];

module.exports = {
  SHENWAN_L2_SECTORS
};
