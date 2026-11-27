module.exports = (sequelize, DataTypes) => {
  const LongTermValueTarget = sequelize.define('LongTermValueTarget', {
    symbol: {
      type: DataTypes.STRING,
      allowNull: false,
      unique: true,
    },
    label: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    far_schelling_point: {
      type: DataTypes.FLOAT,
      allowNull: false,
    },
    sort_order: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
    },
    enabled: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: true,
    },
    source_date: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    notes: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
  }, {
    timestamps: true,
    indexes: [
      {
        fields: ['symbol'],
        unique: true,
        name: 'long_term_value_targets_unique_symbol',
      },
    ],
  });

  return LongTermValueTarget;
};
